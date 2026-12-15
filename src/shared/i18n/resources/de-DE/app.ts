import { zh_cn_app } from "../zh-CN/app";
import type { LocaleMessageSchema } from "../../types";

export const de_de_app = {
  godot_pack_order: {
    title: "Priorität der Ressourcenpakete",
    description:
      "Spätere Ressourcenpakete überschreiben gleichnamige Ressourcen aus früheren Paketen",
  },
  game_backup_warning:
    "Vor dem Fortfahren wird eine vollständige Sicherung des Spielordners empfohlen …!",
  media: {
    zoom_out: "Verkleinern",
    zoom_in: "Vergrößern",
    reset_zoom: "Zoom zurücksetzen",
  },
  metadata: {
    app_name: "LinguaGacha",
  },
  model: {
    catalog_updated: "Modelldatenbank wurde aktualisiert",
    antigravity_risk_notice:
      "Die App ruft die lokale Antigravity CLI direkt über das ACP-Protokoll auf …\nSie erfüllt vollständig die Google-Nutzungsbedingungen, ohne Reverse Engineering oder Injection …\nAngesichts möglicher Fehlalarme können wir jedoch keine absolute Sicherheit garantieren …\nWir empfehlen dringend, kein Antigravity-Modell als <translation>Übersetzungsmodell</translation> festzulegen …!\nWenn du Bedenken hast, lass es weg. Wenn du es nutzt, mach dir keinen Kopf …!",
    group: {
      search: "Suchanbieter",
      llm_preset: "Voreingestellte Anbieter",
      llm_user: "Meine Anbieter",
    },
    usage: {
      agent_search: "Suchmodell",
      agent_search_description:
        "Modell für die Websuche. Das Hauptmodell entscheidet, wann es eingesetzt wird.",
      agent: "Hauptmodell",
      agent_batch_translation: "Übersetzungsmodell",
      agent_media: "Medienmodell",
      agent_description: "Hauptmodell zur Steuerung des Aufgabenablaufs",
      agent_batch_translation_description:
        "Modell für Stapelübersetzungen. Das Hauptmodell entscheidet, wann es eingesetzt wird.",
      agent_media_description:
        "Modell für Audio- und Videoerkennung. Das Hauptmodell entscheidet, wann es eingesetzt wird.\nDie meisten Modelle unterstützen keine Audio- und Videoeingaben; empfohlen wird die Google-Gemini-Reihe.",
      follow: "Hauptmodell folgen",
      unset: "Nicht festgelegt",
    },
    selection: {
      label: "Modell auswählen",
      unavailable: "Kein Modell verfügbar",
    },
    thinking_level: {
      default: "Standard beibehalten",
      default_description:
        "Keine Daten zur Denkstufe senden; den Standardeinstellungen der Plattform folgen",
      off: "Off",
      low: "Low",
      medium: "Medium",
      high: "High",
      xhigh: "Extra High",
      max: "MAX",
    },
  },
  action: {
    quit: "Beenden",
    minimize: "Minimieren",
    next: "Weiter",
    move_to_top: "An den Anfang verschieben",
    move_to_bottom: "An das Ende verschieben",
    add: "Hinzufügen",
    cancel: "Abbrechen",
    confirm: "Bestätigen",
    close: "Schließen",
    open: "Öffnen",
    create: "Erstellen",
    delete: "Löschen",
    edit: "Bearbeiten",
    export: "Exportieren",
    import: "Importieren",
    preset: "Voreinstellung",
    reset: "Zurücksetzen",
    retry: "Erneut versuchen",
    save: "Speichern",
    skip: "Überspringen",
    overwrite: "Überschreiben",
    replace: "Ersetzen",
    handle_with_agent: "Mit AGENT bearbeiten",
    loading: "Wird geladen",
    select_file: "Datei auswählen",
    select_folder: "Ordner auswählen",
  },
  feedback: {
    name_required: "Gib einen Namen ein",
    invalid_file_name: "Der Dateiname enthält unzulässige Zeichen …",
    activate_link: "Der Link konnte nicht verarbeitet werden …",
    load_failed: "Laden fehlgeschlagen …",
    refresh_failed: "Aktualisieren fehlgeschlagen …",
    query_failed: "Abfrage fehlgeschlagen …",
    modify_failed: "Änderung fehlgeschlagen …",
    create_failed: "Erstellen fehlgeschlagen …",
    delete_failed: "Löschen fehlgeschlagen …",
    rename_failed: "Umbenennen fehlgeschlagen …",
    import_failed: "Import fehlgeschlagen …",
    export_failed: "Export fehlgeschlagen …",
    copy_failed: "Kopieren fehlgeschlagen …",
    read_failed: "Lesen fehlgeschlagen …",
    operation_running: "Vorgang wird ausgeführt …",
    operation_success: "Vorgang erfolgreich …",
    operation_failed: "Vorgang fehlgeschlagen …",
    content_unavailable: "Inhalt nicht verfügbar",
    save_failed: "Speichern fehlgeschlagen …",
    model_request_failed: "Modellanfrage fehlgeschlagen …",
    validation_failed: "Ungültige Anfrageparameter",
    initial_load_failed:
      "Die Anwendungsdaten konnten nicht geladen werden. Bitte erneut versuchen …",
    export_success: "Daten exportiert",
    import_success: "Daten importiert",
    no_valid_data: "Keine gültigen Daten",
    update_failed: "Aktualisierung fehlgeschlagen …",
    project_settings_saved: "Projekteinstellungen gespeichert",
  },
  error_boundary: {
    eyebrow: "Renderer Runtime",
    title: "Seiten-Laufzeitfehler",
    description:
      "Dieses Fenster wurde in die geschützte Ansicht gewechselt, und die Fehlerdetails wurden in die Protokolle geschrieben …",
  },
  project_prefilter: {
    mtool_optimizer_enable: {
      title: "MTool-Optimierer",
      description:
        "Für MTool-Text <emphasis>reduziert dies die Übersetzungszeit und Token um bis zu 40%</emphasis>.\nStandardmäßig aktiviert.",
    },
  },
  close_confirm: {
    description: "Anwendung wirklich beenden …?",
  },
  quality_rule_import: {
    duplicate_description: "{COUNT} doppelte Regeln erkannt. Bitte Vorgehensweise wählen …",
  },
  update: {
    action: "Aktualisieren",
    restart_confirm: "Neustarten und aktualisieren",
    launching: "Wird verarbeitet …",
  },
  drop: {
    release: "Zum Anwenden loslassen",
    project_only: "Hier können nur .lg-Projektdateien abgelegt werden",
    select_multiple_unavailable:
      "Es kann nur eine Datei oder ein Ordner gleichzeitig abgelegt werden",
    select_unavailable:
      "Der lokale Pfad der abgelegten Datei ist derzeit nicht verfügbar. Bitte stattdessen per Klick auswählen …",
    multiple_unavailable: "Es kann nur eine Datei gleichzeitig abgelegt werden",
    unavailable:
      "Der lokale Pfad der abgelegten Datei ist derzeit nicht verfügbar. Bitte stattdessen per Klick importieren …",
  },
  toggle: {
    option: {
      disabled: "OFF",
      enabled: "ON",
    },
  },
  state: {
    disabled: "OFF",
    enabled: "ON",
  },
  editor: {
    line_wrap: "Zeilenumbruch",
  },
  tooltip: {
    value: "{TITLE} · {VALUE}",
  },
  drag: {
    enabled: "Zum Neuanordnen ziehen",
    disabled: "Ziehen deaktiviert",
    handle: "Ziehen",
  },
  language: {
    ALL: "Alle",
    ZH: "Chinesisch",
    "ZH-HANT": "Chinesisch (traditionell)",
    EN: "Englisch",
    JA: "Japanisch",
    KO: "Koreanisch",
    RU: "Russisch",
    AR: "Arabisch",
    DE: "Deutsch",
    FR: "Französisch",
    PL: "Polnisch",
    ES: "Spanisch",
    IT: "Italienisch",
    PT: "Portugiesisch",
    HU: "Ungarisch",
    TR: "Türkisch",
    TH: "Thailändisch",
    ID: "Indonesisch",
    VI: "Vietnamesisch",
  },
  workspace: {
    projects: "Projekte",
    projects_empty: "Keine Projekte",
    skills: "Skills",
    workbench: "Arbeitsbereich",
    quality: "Qualität",
    more: "Mehr",
    close_chat: "Unterhaltung schließen",
    close_chat_confirm: "Unterhaltung wirklich schließen …?",
    reveal_path: "Im Ordner anzeigen",
    remove_recent: "Aus Liste entfernen",
    remove_confirm:
      "Projekt wirklich schließen und aus der Liste zuletzt geöffneter Projekte entfernen …?",
    close_busy: "Ein Projektvorgang läuft",
    files: "Dateien",
  },
  navigation_action: {
    resize_sidebar: "Breite der Seitenleiste ändern",
    appearance: "Darstellung",
    font: "Schriftart",
    font_size: "Schriftgröße",
    font_size_option: {
      normal: "Standard",
      larger: "Größere Schrift",
      largest: "Noch größere Schrift",
    },
    font_option: {
      lg_base: "LGBase",
      system: "Systemschriftart",
    },
    theme: "Design",
    theme_option: {
      system: "Systemeinstellung",
      light: "Hell",
      dark: "Dunkel",
    },
    language: "Sprache",
    logs: "Protokolle",
  },
  profile: {
    status: "Ciallo～(∠・ω< )⌒✮",
    status_tooltip: "Startseite",
    update_available: "Neue Version herunterladen …!",
    update_available_tooltip: "Update-Bestätigungsdialog öffnen",
  },
  agent_input: {
    import_sources:
      "Erkenne zuerst übersetzbare Inhalte unter den folgenden Pfaden und füge sie in geeigneter Form zum Projekt hinzu:",
    steps_intro: "Führe die Schritte der Reihe nach aus:",
    path_placeholder: "[Dateipfade hier eingeben oder Dateien hierher ziehen]",
    steps: {
      glossary: "Terminologie extrahieren",
      translate: "Gesamten Text übersetzen",
      review: "Übersetzung prüfen",
    },
  },
  translation_export: {
    agent_request: "Exportiere die Übersetzungen, ohne weitere Aktionen auszuführen",
    action: "Übersetzungen exportieren",
    confirmation: {
      agent_description:
        "Dieses Projekt enthält Assets, die AGENT zurückschreiben muss. Der direkte Export überspringt diese Assets …",
      description: "Die derzeit verfügbaren Übersetzungen wirklich exportieren …?",
      checking: "Projektdateien und Korrekturwarnungen werden geprüft …",
      check_failed:
        "Projektdateien oder Korrekturwarnungen konnten nicht geprüft werden. Erneut prüfen oder von AGENT bearbeiten lassen …",
      warning_description:
        "Es wurden {COUNT} Korrekturwarnungen erkannt. Warnungen weisen nicht unbedingt auf Fehler hin. Wir empfehlen jedoch, zuerst mindestens eine automatische Prüfung mit AGENT durchzuführen. Fortfahren …?",
      retry_check: "Erneut prüfen",
      export_supported: "Nur unterstützte Dateien exportieren",
      export_directly: "Direkt exportieren",
    },
    directory: {
      translated: "Übersetzung",
      bilingual: "Übersetzung_Zweisprachig",
    },
    log: {
      started: "Übersetzungen werden exportiert …",
      succeeded: "Übersetzungen exportiert …",
      failed: "Export der Übersetzungen fehlgeschlagen …",
      open_output_folder_failed: "Fehler beim Öffnen des Ausgabeordners …",
    },
  },
  native_file_filter: {
    project: "LinguaGacha-Projekt",
    supported_json_xlsx_files: "Unterstützte Dateien (*.json *.xlsx)",
    json_files: "JSON-Dateien (*.json)",
    excel_files: "Excel-Dateien (*.xlsx)",
    supported_txt_files: "Unterstützte Dateien (*.txt)",
    font_files: "Schriftdateien (*.ttf)",
    executable_files: "Ausführbare Dateien (*.exe)",
  },
  diagnostic: {
    agent: {
      skill_load_failed: "AGENT-Skill konnte nicht geladen werden …",
    },
    api_gateway: {
      direct_route_failed: "API Gateway-Direkt-Routing fehlgeschlagen …",
    },
    default_preset: {
      prompt_load_failed: "Fehler beim Laden der Standard-Prompt-Voreinstellung …",
      quality_rule_load_failed: "Fehler beim Laden der Standard-Qualitätsregel-Voreinstellung …",
    },
    lifecycle: {
      child_process_exited: "Electron-Kindprozess beendet …",
      app_start_failed: "LinguaGacha konnte nicht gestartet werden …",
      backend_gateway_start_failed: "Backend-/Gateway-Start fehlgeschlagen …",
      main_fatal_uncaught:
        "Electron-Hauptprozess hat eine unbehandelte schwerwiegende Ausnahme abgefangen …",
    },
    renderer: {
      main_frame_load_failed: "Renderer-Hauptframe konnte nicht geladen werden …",
      process_exited: "Renderer-Prozess beendet …",
      reported_error: "Renderer hat einen Frontend-Zustandsfehler erfasst …",
      subframe_load_failed: "Renderer-Unterframe konnte nicht geladen werden …",
      window_unresponsive: "Fenster reagiert nicht mehr …",
    },
  },
  log: {
    app_version: "LinguaGacha v{VERSION} …",
    package_source: {
      official:
        "Auf Basis der Netzwerkerkennung verwenden npm und uv das offizielle Paket-Repository …",
      mirror:
        "Auf Basis der Netzwerkerkennung verwenden npm und uv einen chinesischen Paketspiegel …",
    },
    default_preset_loaded: "Standard-Voreinstellungen automatisch geladen: {NAMES} …",
    system_closed_dropped:
      "Protokollsystem ist heruntergefahren; neues Protokoll wird verworfen: {MESSAGE}",
    provider: "Anbieter",
    api_type: "API-Typ",
    api_url: "API-URL",
    model_id: "Modell-ID",
    test_instruction: "Testanweisungen:",
    request_messages: "Aufgabenanweisungen:",
    thinking_process: "Denkprozess:",
    rule_analysis: "Regelanalyse:",
    model_response: "Modellantwort:",
    model_test_succeeded: "Test erfolgreich",
    model_test_result:
      "Dauer {TIME} Sekunden\nEingabe {PT} Tokens, Denkprozess {RT} Tokens, Ausgabe {CT} Tokens",
    task_result:
      "Dauer {TIME} Sekunden, {STATUS}\nEingabe {PT} Tokens, Denkprozess {RT} Tokens, Ausgabe {CT} Tokens",
    all_succeeded: "Alles erfolgreich",
    translation_response_partially_invalid: "Einige Übersetzungen konnten nicht validiert werden …",
    model_response_invalid: "Das Modell hat ungültige Daten zurückgegeben …",
    request_failed: "Anfrage fehlgeschlagen: {ERROR} …",
    request_timeout: "Zeitüberschreitung bei der Netzwerkanfrage",
    batch_translation_ended: "Stapelübersetzung beendet …",
    batch_request_ended: "Stapelanfragen beendet …",
    api_test_timeout: "Anfrage-Zeitüberschreitung ({SECONDS}s)",
    api_test_fail: "API-Test fehlgeschlagen …",
  },
  sort: { ascending: "Aufsteigend", descending: "Absteigend", clear: "Sortierung aufheben" },
  language_role: { source: "Quellsprache", target: "Zielsprache" },
} satisfies LocaleMessageSchema<typeof zh_cn_app>;
