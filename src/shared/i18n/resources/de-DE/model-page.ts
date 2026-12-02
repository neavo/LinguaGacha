import { zh_cn_model_page } from "../zh-CN/model-page";
import type { LocaleMessageSchema } from "../../types";

export const de_de_model_page = {
  antigravity: {
    missing: "Installieren Sie die Antigravity CLI und fügen Sie agy zum PATH hinzu.",
    configure: "Zum Einrichten klicken",
    checking: "Wird geprüft …",
    connected: "Mit Antigravity CLI verbunden",
    setup_instruction:
      "Die App ruft die lokale Antigravity CLI direkt über ACP auf …\nInstallieren Sie zuerst die Antigravity CLI, melden Sie sich an und starten Sie die App neu …",
    login:
      "Führen Sie agy oder agy acp --login im Terminal aus, melden Sie sich an und prüfen Sie die Verbindung erneut.",
    account_version: "Antigravity CLI v{VERSION}",
  },
  auth: {
    open_login_page: "Anmeldeseite öffnen",
    copy_link: "Link kopieren",
    copied: "Kopiert",
    success: "Zum Anmelden klicken …",
    login: "Anmelden",
    logout: "Abmelden",
  },
  title: "Modellverwaltung",
  category: {
    preset: {
      description: "Integrierte voreingestellte Modelle der Anwendung",
    },
    custom: { description: "Modelle mit API-Schlüssel oder lokaler Adresse" },
  },
  copy_name: "{NAME}_Kopie",
  action: {
    recheck: "Erneut prüfen",
    open_download_page: "Downloadseite öffnen",
    view_usage: "Nutzung anzeigen",
    reset: "Modell zurücksetzen",
    delete: "Modell löschen",
    copy: "Duplizieren",
    basic_settings: "Grundeinstellungen",
    advanced_settings: "Erweiterte Einstellungen",
    input: "Eingabe",
    fetch: "Abrufen",
    test: "Testen",
  },
  dialog: {
    selector: {
      search_placeholder: "Filtern …",
      empty: "Keine gültigen Daten …",
    },
  },
  confirm: {
    logout: { description: "Wirklich abmelden …?" },
    delete: {
      description: "Modell wirklich löschen …?",
    },
    reset: {
      description: "Modell wirklich zurücksetzen …?",
    },
  },
  feedback: {
    copy_success: "{NAME} dupliziert",
    delete_last_one: "Unter „Meine Modelle“ muss mindestens ein Modell bleiben",
    agent_limits_adjusted:
      "Ungültige Einstellungen wurden automatisch auf eine gültige Konfiguration angepasst …",
    json_format_error: "JSON-Formatfehler. Bitte ein gültiges JSON-Objekt eingeben …",
    test_failed: "Modelltest fehlgeschlagen. Bitte später erneut versuchen …",
  },
  fields: {
    account: {
      title: "Konto",
      description: "Angemeldet als {ACCOUNT}",
      disconnected: "Nicht angemeldet",
    },
    protocol: {
      title: "API-Protokoll",
      description: "Anfrageprotokoll für diese Modellkonfiguration",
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
      title: "Kontextfenster",
      description: "Gilt nur für AGENT-Aufgaben; 0 = automatisch",
    },
    max_output_tokens: {
      title: "Maximale Ausgabelänge",
      description: "Gilt nur für AGENT-Aufgaben; 0 = automatisch",
    },
    name: {
      title: "Anzeigename",
      description: "Kennzeichnet diese Modellkonfiguration in der App",
      placeholder: "Anzeigenamen eingeben …",
    },
    api_url: {
      title: "API-URL",
      description:
        "Die URL unten sorgfältig auf Fehler prüfen, etwa auf ein fehlendes oder zusätzliches /v1",
      placeholder: "Bitte API-URL eingeben …",
    },
    api_key: {
      title: "API-Schlüssel",
      description: "API-Schlüssel dieses Anbieters eingeben",
      placeholder: "Bitte API-Schlüssel eingeben …",
    },
    model_id: {
      title: "Modellkennung",
      description: "Aktuelle Modellkennung: {MODEL}",
      placeholder: "Bitte Modellkennung eingeben …",
    },
    thinking: {
      title: "Denkstufe",
      description: "Legt das Denkverhalten des Modells fest und beeinflusst Zeit und Verbrauch",
    },
    input_token_limit: {
      title: "Eingabe-Token-Limit",
      description: "Maximale Anzahl von Token, die für jede Aufgabeneingabe erlaubt sind",
    },
    output_token_limit: {
      title: "Ausgabe-Token-Limit",
      description:
        "Maximale Anzahl von Token, die für jede Aufgabenausgabe erlaubt sind, 0 = Automatisch",
    },
    rpm_limit: {
      title: "Anfragen pro Minute (RPM)",
      description:
        "Begrenzt, wie viele Anfragen dieses Modell pro Minute senden kann, 0 = Automatisch",
    },
    concurrency_limit: {
      fixed_default: "Bei 0 gilt ein fester Standardwert von {COUNT} gleichzeitigen Anfragen.",
      title: "Gleichzeitigkeitslimit",
      description:
        "Begrenzt, wie viele Aufgaben dieses Modell gleichzeitig ausführen kann, 0 = Automatisch",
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
