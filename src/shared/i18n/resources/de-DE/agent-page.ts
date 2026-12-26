export const de_de_agent_page = {
  document: {
    open: "Öffnen",
    save_as: "Speichern unter",
  },
  link: {
    copy: "Link kopieren",
    copy_selection: "Ausgewählten Text kopieren",
    jump_to_anchor: "Zum Anker springen",
  },
  function_models: {
    title: "Untermodelle",
  },
  title: "AGENT",
  thinking: "Denkprozess",
  thinking_active: "Denkt nach",
  diagram: {
    render_failed: "Diagramm konnte nicht gerendert werden. Der Mermaid-Quelltext wird angezeigt …",
  },
  markdown: {
    copy_code: "Code kopieren",
    download_code: "Code herunterladen",
    copy_table: "Tabelle kopieren",
    download_table: "Tabelle herunterladen",
    download_diagram: "Diagramm herunterladen",
    copy_format: "Als {format} kopieren",
    download_format: "Als {format} herunterladen",
  },
  image: { title: "Bild" },
  loading: "Sitzung wird wiederhergestellt …",
  empty: {
    message: "「Aibō」, was machen wir als Nächstes  ( •̀ ᗜ •́ )つ▱",
    suggestions: {
      capabilities: "Stell deine Fähigkeiten vor",
      roleplay: "Rollenspiel starten",
      extract_terminology: "Hilf mir, Begriffe zu extrahieren",
      translate_full_text: "Hilf mir, den gesamten Text zu übersetzen",
      review_translation: "Übersetzung prüfen und korrigieren",
      auto_translate: "Auto-Übersetzung",
    },
  },
  input: {
    placeholder: "Aufgabe beschreiben oder mit @ einen Skill oder Befehl wählen …",
    empty_project_placeholder: "Dateien oder Ordner zum Übersetzen hierher ziehen …",
    edit_assistant_placeholder: "Modellantwort bearbeiten …",
    newline: "Neue Zeile",
  },
  mention: {
    files: {
      workspace: "Arbeitsbereichsdatei",
      upload: "Upload",
      items: "{COUNT} Einträge",
      loading: "Dateiliste wird geladen …",
      error: "Dateiliste konnte nicht geladen werden …",
    },
    groups: { files: "Dateien", skills: "Skills", instructions: "Befehle" },
    instructions: {
      export_translation: {
        description:
          "Dokumente, Untertitel, Spieldateien und weitere Ergebnisse mit den vorhandenen Projektübersetzungen exportieren",
      },
      update_file: {
        title: "Dateien aktualisieren",
        description:
          "Dateien aktualisieren und Übersetzungen beibehalten, etwa bei Roman- oder Spiel-Updates",
        request:
          "Aktualisiere die entsprechenden Projektdateien mit den folgenden Dateien und behalte vorhandene Übersetzungen bei:",
      },
      change_game_font: {
        description:
          "Schrift ändern, um mehr Sprachen zu unterstützen oder die Darstellung zu verbessern",
        font_file: "Schriftdatei:",
        game_path: "Spielpfad:",
        request:
          "Ändere die Schrift des Spiels in die Zielschrift und beachte dabei folgende Regeln:\n1. Ist keine Schriftdatei angegeben, verwende die App-Schrift\n2. Ist kein Spielpfad angegeben, ändere das Spiel des aktuellen Projekts\n3. Frage nur nach, wenn sich die Anforderungen wirklich nicht selbst klären lassen",
      },
      compact_context: {
        title: "Kontext komprimieren",
        description: "Nachrichtenverlauf komprimieren und verfügbaren Kontextplatz freigeben",
        unnecessary: "Noch kein Nachrichtenverlauf zum Komprimieren",
      },
    },
    no_matches: "Keine passenden Einträge …",
  },
  annotation: {
    add: "Anmerkung hinzufügen",
    selected_text: "Text",
    user_comment: "Anmerkung",
    comment_placeholder: "Ausgewählten Text kommentieren …",
  },
  context_usage_warning: "Kontext wird bald komprimiert",
  usage: {
    input: "Eingabe",
    output: "Ausgabe",
    cache_hit_rate: "Cache-Trefferrate",
    context_window: "Kontextfenster",
  },
  question: {
    remaining: "Noch {time}",
    custom: "Benutzerdefiniert",
    custom_placeholder: "Benutzerdefinierte Antwort eingeben …",
  },
  compaction: {
    running: "Kontext wird komprimiert",
    success: "Kontext erfolgreich komprimiert",
    error: "Kontextkomprimierung fehlgeschlagen",
    stopped: "Kontextkomprimierung gestoppt",
    retry: "Kontextkomprimierung fehlgeschlagen · Zum Wiederholen klicken",
  },
  action: {
    help: "Hilfe",
    fork: "Abzweigen",
    send: "Senden",
    stop: "Stoppen",
    applying: "Projektänderungen werden angewendet; der Vorgang kann nicht gestoppt werden",
    new_task: "Neue Aufgabe",
    add_file: "Dateien",
    common_instructions: "Befehle",
    continue: "Fortsetzen",
    edit: "Bearbeiten",
    copy: "Kopieren",
    copied: "Kopiert",
    follow_latest: "Neueste verfolgen",
  },
  editing: {
    user: "Deine Nachricht wird bearbeitet",
    assistant: "Modellantwort wird bearbeitet",
    queue: "Vorgemerkte Nachricht wird bearbeitet",
  },
  queue: {
    send_now: "Jetzt senden",
    sending: "Wird gesendet",
    delete: "Nachricht löschen",
    full: "Nachrichtenwarteschlange voll · {count}/{limit}",
  },
  confirm: {
    fork: "Von dieser Antwort abzweigen und eine neue Unterhaltung erstellen?",
    new_task:
      "Wirklich eine neue Unterhaltung starten und den aktuellen Gesprächsinhalt löschen …?",
    thinking_off:
      "Die Intelligenz von AGENT-Aufgaben nimmt deutlich ab, wenn das Modell-Denken deaktiviert ist. Wirklich fortfahren …?",
  },
  status: {
    question: "Frage",
    running: "Wird verarbeitet",
    success: "Abgeschlossen",
    error: "Fehlgeschlagen",
    stopped: "Gestoppt",
  },
  doing: { current: "In Bearbeitung" },
  tool: {
    input: "Eingabe",
    output: "Ausgabe",
  },
  main_agent: "Hauptagent",
  subagent: {
    title: "Subagent",
    dormant: "Ruhend",
    personas: {
      yuzu: "Yuzu",
      serena: "Serena",
      rin: "Rin",
      ruri: "Ruri",
    },
  },
  round: {
    no_message_text: "Kein Nachrichtentext",
    running: "Wird seit {duration} verarbeitet",
    success: "Abgeschlossen · {duration}",
    error: "Fehlgeschlagen · {duration}",
    stopped: "Gestoppt · {duration}",
  },
  upload: {
    failed: "Upload fehlgeschlagen",
    image_limit: "Pro Nachricht können bis zu {count} Bilder gesendet werden",
  },
  file_saved: "Datei gespeichert",
  error: {
    invalid_file_path: "Ungültiger Dateipfad …",
    question: "Die Entscheidung konnte nicht gesendet werden. Bitte erneut versuchen …",
    restore: "Die Sitzung konnte nicht wiederhergestellt werden. Bitte erneut versuchen …",
    connection: "Verbindung unterbrochen. Wiederverbindung wird abgewartet …",
    send: "Die Nachricht konnte nicht gesendet werden. Der Entwurf wurde beibehalten …",
    continue: "Die Aufgabe konnte nicht fortgesetzt werden. Bitte erneut versuchen …",
    queue_send: "Die Nachricht konnte nicht sofort gesendet werden. Sie bleibt vorgemerkt …",
    stop: "Die Aufgabe konnte nicht gestoppt werden. Bitte erneut versuchen …",
    compact: "Der Kontext konnte nicht komprimiert werden. Bitte erneut versuchen …",
  },
  unavailable: {
    restoring: "Sitzung wird wiederhergestellt",
    runtime_busy: "Eine andere Aufgabe wird ausgeführt",
    settling: "Aktuelle Aufgabe wird beendet",
  },
  star_prompt: {
    action: "✨ Gib mir einen Stern! ( •̀ ᗜ •́ )つ✮",
    description:
      "Dein kleiner Stern ✨ bedeutet LinguaGacha sehr viel …!\nWenn es hilfreich war, gib dem Projekt doch einen Star auf GitHub …!",
    never_remind: "Nicht mehr erinnern",
    open_github: "Zu GitHub",
  },
  mascot: {
    celebrate: {
      a: "Geschafft!",
      b: "Alles fertig, Aibō~",
      c: "Fertig! Das ist wahre Götterkraft!",
      d: "Gotcha! Perfekter Abschluss, Aibō~",
    },
    happy: {
      a: "Mmm… noch einmal streicheln ist okay",
      b: "Was ist denn, Aibō~",
      c: "Du magst mich doch viel lieber als den Blauäugigen, Aibō~",
      d: "Hmpf, das ist eben das Band zwischen uns, Aibō~",
    },
    pout: {
      a: "Hey, hör auf zu pieksen!",
      b: "I-ich werde gar nicht rot!",
      c: "Noch einmal und ich schmolle, hmpf!",
      d: "Pieks mich noch einmal und ich decke meine verdeckte Karte auf, hmpf!",
    },
    bump: {
      a: "Autsch~",
      b: "Hoppla, fast den Kopf gestoßen!",
      c: "Wirf mich doch sanfter, Aibō~",
      d: "Puh… zum Glück hat Kuriboh das abgefangen~",
    },
    dizzy: {
      a: "Uff… mir ist ganz schwindelig…",
      b: "Aibō, das war viel zu hoch!",
      c: "Hör schon auf… meine LP sind längst auf null…",
      d: "Uff… nächste Folge: Lingua-chans Untergang…",
    },
    idle: {
      a: "Was machen wir als Nächstes, Aibō~",
      b: "Mmm… mir ist langweilig, streichel mich doch~",
      c: "Immer einsatzbereit, Aibō~",
      d: "Jetzt bist du am Zug, Aibō~",
      e: "Mir ist langweilig… Lust auf ein Duell, Aibō~",
      f: "Ich lege heimlich eine Karte verdeckt—dein Zug, Aibō~",
    },
    working: {
      a: "Hmm… lass mich kurz überlegen~",
      b: "Ich arbeite fleißig daran, einen Moment noch~",
      c: "Nur die Ruhe, Aibō, überlass das mir~",
      d: "Stück für Stück, es geht gut voran~",
      e: "Ich laufe auf Hochtouren—schau mir zu!",
      f: "Hmpf, so viel Arbeit ist doch ein Klacks!",
      g: "Ruh dich kurz aus, Aibō, den Rest mache ich~",
      h: "Meine Seele brennt lichterloh, Aibō~",
      i: "Ich bin immer noch am Zug~",
      j: "Mein Zug, ich ziehe! Was spiele ich jetzt bloß~",
      k: "Vertrau auf das Herz der Karten—äh, auf mich, Aibō~",
      l: "Zerschmettern! Vernichten! Applaus! Volle Kraft voraus~",
      m: "Nicht spicken—ich drucke keine Karten… äh, ich plane~",
      n: "Mitten in der Kombo… trink ruhig erst mal einen Tee~",
    },
    tips: {
      search_model: {
        a: "💡 Mit einem Suchmodell kann ich online nachschlagen und dir noch besser helfen~",
        b: "💡 Wenn du mir ein Suchmodell gibst, treffe ich Namen und Hintergründe noch genauer!",
      },
      media_model: {
        a: "💡 Leg Gemini o. Ä. als Medienmodell fest, dann werden Audio und Video noch besser~",
        b: "💡 Wenn du das Medienmodell auf Gemini stellst, erkenne ich Audio und Video noch genauer!",
      },
    },
  },
} as const;
