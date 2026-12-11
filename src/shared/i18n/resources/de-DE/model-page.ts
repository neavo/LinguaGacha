import type { zh_cn_model_page } from "../zh-CN/model-page";
import type { LocaleMessageSchema } from "../../types";

export const de_de_model_page = {
  antigravity: {
    configure: "Zum Konfigurieren klicken",
    checking: "Wird geprüft …",
    setup_instruction:
      "Installiere zuerst die Antigravity CLI und melde dich an …\nStarte LinguaGacha anschließend neu, um den Antigravity-Anbieter zu aktivieren …",
  },
  auth: {
    open_login_page: "Anmeldeseite öffnen",
    copy_link: "Link kopieren",
    copied: "Kopiert",
    success: "Angemeldet",
    login: "Anmelden",
    logout: "Abmelden",
  },
  title: "Modellverwaltung",
  category: {
    search: {
      description:
        "Integrierte Anbieter für die Websuche – nach der Einrichtung kann AGENT selbstständig nötige Informationen für Aufgaben abrufen",
    },
    llm_preset: {
      description: "In der App integrierte spezialisierte Modellanbieter – nutzbar als {USAGES}",
    },
    llm_user: {
      description: "Allgemeine Modellanbieter, die du selbst verwaltest – nutzbar als {USAGES}",
    },
  },
  action: {
    open_download_page: "Downloadseite öffnen",
    settings: "Einstellungen",
    reset: "Zurücksetzen",
    delete: "Löschen",
    delete_model: "Modell löschen",
    copy: "Duplizieren",
    edit: "Bearbeiten",
    add_manual: "Manuell eingeben",
    add_from_list: "Aus Liste wählen",
    concurrency_limit: "Parallelitätslimits",
    advanced_settings: "Erweiterte Einstellungen",
    test: "Testen",
    test_model: "Modell testen",
  },
  dialog: {
    selector: {
      search_placeholder: "Filtern …",
      empty: "Keine gültigen Daten …",
      added: "Hinzugefügt",
    },
  },
  confirm: {
    logout: { description: "Wirklich abmelden …?" },
    delete: {
      description: "Anbieter wirklich löschen …?",
    },
    delete_model: {
      description: "Modell wirklich löschen …?",
    },
    reset: {
      description: "Anbieter wirklich zurücksetzen …?",
    },
  },
  feedback: {
    search_api_key_not_configured:
      "Bitte zuerst den API-Schlüssel für diesen Suchanbieter eingeben.",
    protocol_changed_check_api_url:
      "Protokoll geändert. Prüfe, ob die API-URL angepasst werden muss …",
    delete_last_provider: "Mindestens ein Anbieter muss erhalten bleiben …",
    delete_last_model: "Mindestens ein Modell muss erhalten bleiben …",
    agent_limits_adjusted:
      "Ungültige Einstellungen wurden automatisch auf eine gültige Konfiguration angepasst …",
    api_url_required: "Gib eine API-URL ein",
    api_key_invalid: "Gib einen einzeiligen API-Schlüssel ein",
    model_id_required: "Gib eine Modell-ID ein",
    model_id_duplicated: "Doppelte Modell-ID",
    integer_range_invalid: "Gib eine ganze Zahl zwischen {MIN} und {MAX} ein",
    decimal_range_invalid: "Gib eine Zahl zwischen {MIN} und {MAX} ein",
    json_format_error: "JSON-Formatfehler. Bitte ein gültiges JSON-Objekt eingeben …",
    test_failed: "Modelltest fehlgeschlagen. Bitte später erneut versuchen …",
  },
  fields: {
    docs: { title: "Offizielle Dokumentation" },
    protocol: {
      title: "API-Protokoll",
      description: "Anfrageprotokoll für diesen Anbieter",
    },
    models: {
      title: "Modelle",
      auto: "Auto",
    },
    speed: {
      ultrafast: "UltraFast",
      default_description:
        "Keine Geschwindigkeitsstufe vorgeben und die Standardeinstellung der Plattform verwenden.",
      title: "Geschwindigkeitsstufe",
      description:
        "Legt die Geschwindigkeitsstufe des Modells fest. Der Anbieter entscheidet, ob sie angewendet wird. Bei Anwendung fallen zusätzliche Gebühren an.",
      standard: "Standard",
      fast: "Schnell",
      default: "Standard beibehalten",
    },
    context_window: {
      title: "Modell-Kontextfenster",
      description:
        "Modelleigenschaft; vorsichtig setzen, falsche Werte können Fehler auslösen, in Token, 0 = Automatisch",
    },
    max_output_tokens: {
      title: "Maximale Modell-Ausgabelänge",
      description:
        "Modelleigenschaft; vorsichtig setzen, falsche Werte können Fehler auslösen, in Token, 0 = Automatisch",
    },
    name: {
      title: "Anzeigename",
      description: "Zur Identifizierung in der App",
      placeholder: "Anzeigenamen eingeben …",
    },
    api_url: {
      title: "API-URL",
      description: "Anfrage-URL {URL}",
      placeholder: "Bitte API-URL eingeben …",
    },
    api_key: {
      title: "API-Schlüssel",
      description: "API-Schlüssel dieses Anbieters eingeben",
      placeholder: "Bitte API-Schlüssel eingeben …",
    },
    model_id: {
      title: "Modellkennung",
      description: "Remote-Modellkennung für Anfragen an den Anbieter",
      placeholder: "Bitte Modellkennung eingeben …",
    },
    thinking: {
      title: "Denkstufe",
      description: "Legt das Denkverhalten des Modells fest und beeinflusst Zeit und Verbrauch",
    },
    input_token_limit: {
      title: "Chunk-Größe für Stapelübersetzung",
      description: "Steuert die Länge des pro Aufgabe gesendeten Quelltextes in Token",
    },
    output_token_limit: {
      title: "Ausgabelimit für Stapelanfragen",
      description:
        "Schützt Stapel- und Übersetzungswarteschlangen vor Endlosausgaben, in Token, 0 = Automatisch",
    },
    rpm_limit: {
      title: "Anfragen pro Minute (RPM)",
      description: "Begrenzt Anfragen pro Minute, 0 = Automatisch",
    },
    concurrency_limit: {
      title: "Gleichzeitigkeitslimit",
      description: "Begrenzt gleichzeitige Aufgaben, 0 = Automatisch",
    },
    top_p: {
      title: "top_p",
      description: "Vorsichtig einstellen, ungültige Werte können Fehler verursachen",
    },
    temperature: {
      title: "temperature",
      description: "Vorsichtig einstellen, ungültige Werte können Fehler verursachen",
    },
    extra_headers: {
      title: "Benutzerdefinierte Anfrage-Header",
      description:
        "Anfrageheader vorsichtig setzen: Falsche Werte können Ergebnisse verfälschen oder Fehler auslösen",
      placeholder: 'Beispiel: {"Authorization": "Bearer xxx"}',
    },
    extra_body: {
      title: "Benutzerdefinierter Anfrage-Body",
      description:
        "Anfrageparameter vorsichtig setzen: Falsche Werte können Ergebnisse verfälschen oder Fehler auslösen",
      placeholder: 'Beispiel: {"seed": 42}',
    },
  },
} satisfies LocaleMessageSchema<typeof zh_cn_model_page>;
