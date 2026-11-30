//go:build windows

package main

import (
	"archive/zip"
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"testing/synctest"
	"time"
)

// 参数和 ZIP 路径都来自进程边界，拒绝缺失目标和目录逃逸。
func TestPlanAndArchivePaths(t *testing.T) {
	dir := t.TempDir()
	plan, err := parseBerserkerPlan([]string{"--zip", "update.zip", "--target", dir})
	if err != nil || plan.targetDir != dir {
		t.Fatalf("plan=%+v err=%v", plan, err)
	}
	if _, err := parseBerserkerPlan([]string{"--zip", "update.zip"}); err == nil {
		t.Fatal("缺少参数应失败")
	}
	for _, name := range []string{"/absolute/evil.exe", "C:/evil.exe", ".", `..\evil.exe`} {
		if _, err := resolveArchiveDestination(dir, name); err == nil {
			t.Fatalf("未拒绝路径 %q", name)
		}
	}
}

// 成功更新会重试短暂占用，重建两个快照目录，并在按键后重启。
func TestRunBerserkerUpdatesAndWaitsForKey(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		dir := t.TempDir()
		obsoleteFiles := map[string]string{
			"resources/obsolete.txt": "obsolete",
			"locales/obsolete.pak":   "obsolete",
		}
		preservedFiles := map[string]string{
			"userdata/keep.txt": "user",
			"log/keep.txt":      "log",
			"unknown.txt":       "unknown",
		}
		writeInstallFiles(t, dir, obsoleteFiles)
		writeInstallFiles(t, dir, preservedFiles)
		packageFiles := []string{"resources/app.asar", "./LOCALES/EN-US.PAK", "app.exe"}
		archive := makeArchive(t, packageFiles)
		// 虚拟时间在更新器等待重试时才推进，确保第一次删除撞上真实占用。
		release := lockInstallFile(t, filepath.Join(dir, "resources/obsolete.txt"))
		time.AfterFunc(pollInterval, release)

		var output bytes.Buffer
		started := false
		stdin := strings.NewReader("x")
		code := runBerserker([]string{"--zip", archive, "--target", dir}, stdin, &output, func(app string) error {
			if stdin.Len() != 0 {
				t.Fatal("按键前启动了应用")
			}
			if app != filepath.Join(dir, "app.exe") {
				t.Fatalf("重启目标错误: %s", app)
			}
			started = true
			return nil
		})
		if code != 0 || !started {
			t.Fatal(output.String())
		}
		for _, name := range packageFiles {
			content, err := os.ReadFile(filepath.Join(dir, name))
			if err != nil || string(content) != name {
				t.Fatalf("%s: %q %v", name, content, err)
			}
		}
		for name := range obsoleteFiles {
			if _, err := os.Stat(filepath.Join(dir, name)); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("旧文件应已移除 %s: %v", name, err)
			}
		}
		assertInstallFileContents(t, dir, preservedFiles)
	})
}

// 主程序必须先覆盖，其余条目沿用包内顺序。
func TestPrepareArchiveFilesPutsAppFirst(t *testing.T) {
	dir := t.TempDir()
	archive, err := zip.OpenReader(makeArchive(t, []string{"resources/app.asar", "locales/en-US.pak", "app.exe"}))
	if err != nil {
		t.Fatal(err)
	}
	defer archive.Close()
	plan := berserkerPlan{targetDir: dir, appPath: filepath.Join(dir, "app.exe")}
	if err := prepareArchiveFiles(archive.File, plan); err != nil {
		t.Fatal(err)
	}
	for index, name := range []string{"app.exe", "resources/app.asar", "locales/en-US.pak"} {
		if archive.File[index].Name != name {
			t.Fatalf("条目 %d 应为 %s，实际为 %s", index, name, archive.File[index].Name)
		}
	}
}

// 一项操作用尽预算后，下一项占用直接返回错误。
func TestSharingBudgetIsSharedAcrossOperations(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		budget := retryBudget{remaining: pollInterval}
		first := true
		if err := budget.run(func() error {
			if first {
				first = false
				return sharingViolation
			}
			return nil
		}, io.Discard); err != nil {
			t.Fatal(err)
		}
		calls := 0
		err := budget.run(func() error {
			calls++
			return sharingViolation
		}, io.Discard)
		if !errors.Is(err, sharingViolation) || calls != 1 {
			t.Fatalf("等待预算应已用尽: err=%v calls=%d", err, calls)
		}
	})
}

// 主程序持续不可写时保留旧发行快照，且失败原因应指向主程序占用。
func TestRunBerserkerPreservesSnapshotDirsWhenAppLocked(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		dir := t.TempDir()
		oldFiles := map[string]string{
			"app.exe":            "old-app",
			"resources/app.asar": "old-asar",
			"locales/old.pak":    "old-locale",
		}
		writeInstallFiles(t, dir, oldFiles)
		defer lockInstallFile(t, filepath.Join(dir, "app.exe"))()

		archive := makeArchive(t, []string{"app.exe", "resources/app.asar", "locales/en-US.pak"})
		var output bytes.Buffer
		code := runBerserker([]string{"--zip", archive, "--target", dir}, strings.NewReader("x"), &output, func(string) error {
			t.Fatal("失败后启动了应用")
			return nil
		})
		assertInstallFileContents(t, dir, oldFiles)
		if code != 1 || !strings.Contains(output.String(), "主程序仍被占用") ||
			strings.Contains(output.String(), "部分程序文件可能已更新") {
			t.Fatalf("应在删除前报告主程序占用: code=%d output=%s", code, output.String())
		}
	})
}

// 删除第二个快照目录失败时，须报告已可能部分更新。
func TestRunBerserkerReportsPartialUpdateWhenSnapshotLocked(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		dir := t.TempDir()
		writeInstallFiles(t, dir, map[string]string{
			"resources/old.txt": "old-resource",
			"locales/old.pak":   "old-locale",
		})
		defer lockInstallFile(t, filepath.Join(dir, "locales/old.pak"))()

		archive := makeArchive(t, []string{"app.exe", "resources/app.asar", "locales/en-US.pak"})
		var output bytes.Buffer
		code := runBerserker([]string{"--zip", archive, "--target", dir}, strings.NewReader("x"), &output, func(string) error {
			t.Fatal("失败后启动了应用")
			return nil
		})
		if code != 1 || !strings.Contains(output.String(), "无法替换 locales 目录") ||
			!strings.Contains(output.String(), "部分程序文件可能已更新") {
			t.Fatalf("删除超时应输出修复指引: code=%d output=%s", code, output.String())
		}
		if _, err := os.Stat(filepath.Join(dir, "resources")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("应先删除 resources: %v", err)
		}
	})
}

// 更新包目录不完整或逃逸时，在任何覆盖与重启之前失败。
func TestInvalidArchiveDoesNotWriteOrStart(t *testing.T) {
	dir := t.TempDir() // 连续更新共用安装目录，每次运行须覆盖上次日志。
	oldFiles := map[string]string{
		"app.exe":           "old-app",
		"resources/old.txt": "old-resource",
		"locales/old.pak":   "old-locale",
	}
	writeInstallFiles(t, dir, oldFiles)
	for _, test := range []struct {
		message string
		files   []string
	}{
		{"更新包缺少 app.exe", []string{"resources/app.asar", "locales/en-US.pak"}},
		{"更新包缺少 resources/app.asar", []string{"app.exe", "locales/en-US.pak"}},
		{"更新包缺少语言资源 locales/*.pak", []string{
			"app.exe", "resources/app.asar", "locales/sub/en-US.pak", "locales/readme.txt", "locales/empty.pak/",
		}},
		{"更新包包含非法路径", []string{"app.exe", "resources/app.asar", "locales/en-US.pak", "../evil.exe"}},
	} {
		t.Run(test.message, func(t *testing.T) {
			var output bytes.Buffer
			archive := makeArchive(t, test.files)
			code := runBerserker([]string{"--zip", archive, "--target", dir}, strings.NewReader("x"), &output, func(string) error {
				t.Fatal("失败后启动了应用")
				return nil
			})
			if code != 1 || !strings.Contains(output.String(), test.message) {
				t.Fatalf("code=%d output=%s", code, output.String())
			}
			assertInstallFileContents(t, dir, oldFiles)
			log, err := os.ReadFile(filepath.Join(dir, "log", "update.log"))
			_, body, _ := bytes.Cut(log, []byte("\n")) // 首行记录本次启动时间。
			if err != nil || !bytes.Equal(body, output.Bytes()) {
				t.Fatalf("失败日志应只包含本次输出: %v", err)
			}
		})
	}
	if _, err := os.Stat(filepath.Join(dir, "..", "evil.exe")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("逃逸路径应未写入: %v", err)
	}
}

// 查询失败只有在等待期限内且属于访问拒绝时才允许重新观察。
func TestWaitCountdownQueryFailures(t *testing.T) {
	denied := fmt.Errorf("PID=123: %w", syscall.ERROR_ACCESS_DENIED)
	for _, test := range []struct {
		name      string
		results   []error
		wantDone  bool
		wantError error
	}{
		{"退出过渡后消失", []error{denied, nil}, true, nil},
		{"持续拒绝保留诊断", []error{denied, denied}, false, denied},
		{"其它错误立即失败", []error{syscall.ERROR_FILE_NOT_FOUND}, false, syscall.ERROR_FILE_NOT_FOUND},
	} {
		t.Run(test.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				calls := 0
				started := time.Now()
				done, err := waitCountdown(io.Discard, processWait, "", "", func() (bool, error) {
					result := test.results[min(calls, len(test.results)-1)]
					calls++
					return result == nil, result
				})
				if done != test.wantDone || !errors.Is(err, test.wantError) {
					t.Fatalf("done=%v err=%v", done, err)
				}
				if errors.Is(test.wantError, syscall.ERROR_ACCESS_DENIED) && time.Since(started) != processWait {
					t.Fatalf("持续拒绝须等到本阶段期限结束: %v", time.Since(started))
				}
				if errors.Is(test.wantError, syscall.ERROR_FILE_NOT_FOUND) && calls != 1 {
					t.Fatalf("非占用错误应立即返回: calls=%d", calls)
				}
			})
		})
	}
}

// 正常退出与强制清理都按完整路径等待，另一个安装目录的同名进程继续运行。
func TestStopAppProcessesMatchesFullPath(t *testing.T) {
	for _, natural := range []bool{true, false} {
		t.Run(fmt.Sprintf("natural=%v", natural), func(t *testing.T) {
			target, targetDone, exit := startHelper(t)
			other, _, _ := startHelper(t)
			if natural {
				exit()
			}
			var diagnostics bytes.Buffer
			if err := stopAppProcesses(target, io.Discard, &diagnostics); err != nil {
				t.Fatal(err)
			}
			select {
			case <-targetDone:
			case <-time.After(5 * time.Second):
				t.Fatal("目标进程未退出")
			}
			remaining, err := findAppProcesses(other)
			if err != nil {
				t.Fatal(err)
			}
			defer closeProcesses(remaining)
			if len(remaining) != 1 {
				t.Fatal("错误结束了其它目录的 app.exe")
			}
			if forced := diagnostics.Len() != 0; forced == natural {
				t.Fatalf("终止方式异常: natural=%v diagnostics=%s", natural, diagnostics.String())
			}
		})
	}
}

// 独立运行时维持一个真实 Windows 进程，关闭标准输入后退出。
func TestProcessHelper(t *testing.T) {
	if os.Getenv("LINGUAGACHA_UPDATER_HELPER") != "1" {
		return
	}
	os.Stdout.Write([]byte("R"))
	var one [1]byte
	os.Stdin.Read(one[:])
	os.Exit(0)
}

// 隔离可执行文件目录，等待就绪信号并在测试结束时回收进程。
func startHelper(t *testing.T) (string, <-chan struct{}, func()) {
	t.Helper()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(executable)
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(t.TempDir(), "app.exe")
	if err := os.WriteFile(target, data, 0o700); err != nil {
		t.Fatal(err)
	}
	command := exec.Command(target, "-test.run=^TestProcessHelper$")
	command.Env = append(os.Environ(), "LINGUAGACHA_UPDATER_HELPER=1")
	command.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	stdin, err := command.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	finished := make(chan struct{})
	go func() { command.Wait(); close(finished) }()
	t.Cleanup(func() { stdin.Close(); command.Process.Kill(); <-finished })
	ready := make(chan error, 1)
	go func() { var one [1]byte; _, err := io.ReadFull(stdout, one[:]); ready <- err }()
	select {
	case err := <-ready:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("辅助进程未就绪")
	}
	return target, finished, func() { stdin.Close() }
}

// 持有只共享读取的 Windows 文件句柄，模拟其他进程占用。
func lockInstallFile(t *testing.T, path string) func() {
	t.Helper()
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	handle, err := syscall.CreateFile(name, syscall.GENERIC_READ, syscall.FILE_SHARE_READ, nil, syscall.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	return func() { syscall.CloseHandle(handle) }
}

func writeInstallFiles(t *testing.T, dir string, files map[string]string) {
	t.Helper()
	for name, content := range files {
		file := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func assertInstallFileContents(t *testing.T, dir string, files map[string]string) {
	t.Helper()
	for name, expected := range files {
		content, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil || string(content) != expected {
			t.Fatalf("%s: 内容为 %q，期望 %q，读取错误 %v", name, content, expected, err)
		}
	}
}

// ZIP 条目按输入顺序创建，让测试能观察主程序的优先处理。
func makeArchive(t *testing.T, names []string) string {
	t.Helper()
	file := filepath.Join(t.TempDir(), "update.zip")
	target, err := os.Create(file)
	if err != nil {
		t.Fatal(err)
	}
	writer := zip.NewWriter(target)
	for _, name := range names {
		entry, err := writer.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if strings.HasSuffix(name, "/") {
			continue
		}
		if _, err := io.WriteString(entry, name); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := target.Close(); err != nil {
		t.Fatal(err)
	}
	return file
}
