import { zh_cn_model_page } from "../zh-CN/model-page";
import type { LocaleMessageSchema } from "../../types";

export const de_de_model_page = {
  antigravity: {
    missing: "Installieren Sie die Antigravity CLI und fügen Sie agy zum PATH hinzu.",
    login: "Führen Sie agy login in einem Terminal aus und versuchen Sie es erneut.",
  },
  auth: {
    open_login_page: "Anmeldeseite im Standardbrowser öffnen",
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
    custom_google: {
      description: "Benutzerdefinierte Modelle, kompatibel mit dem Google Gemini API-Format",
    },
    custom_openai: {
      description: "Benutzerdefinierte Modelle, kompatibel mit dem OpenAI API-Format",
    },
    custom_openai_responses: {
      description: "Benutzerdefinierte Modelle, kompatibel mit dem OpenAI Responses API-Format",
    },
    custom_anthropic: {
      description: "Benutzerdefinierte Modelle, kompatibel mit dem Anthropic Claude API-Format",
    },
  },
  copy_name: "{NAME}_Kopie",
  action: {
    reset: "Modell zurücksetzen",
    delete: "Modell löschen",
    copy: "Duplizieren",
    basic_settings: "Grundeinstellungen",
    task_settings: "Aufgabeneinstellungen",
    advanced_settings: "Erweiterte Einstellungen",
    input: "Eingabe",
    fetch: "Abrufen",
    test: "Testen",
  },
  dialog: {
    selector: {
      loading: "Modellliste wird geladen …",
      search_placeholder: "Modelle filtern …",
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
    copy_success: "Modell dupliziert\nGruppe: {CATEGORY}\nName: {NAME}",
    delete_last_one: "In jeder Kategorie muss mindestens ein Modell verbleiben …",
    agent_limits_adjusted:
      "Ungültige Einstellungen wurden automatisch auf eine gültige Konfiguration angepasst …",
    json_format_error: "JSON-Formatfehler. Bitte ein gültiges JSON-Objekt eingeben …",
    test_failed: "Modelltest fehlgeschlagen. Bitte später erneut versuchen …",
  },
  fields: {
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
      title: "Modellname",
      description: "Modellname, der nur zur Anzeige in der Anwendung dient",
      placeholder: "Bitte Modellnamen eingeben …",
    },
    api_url: {
      title: "API-URL",
      description:
        "Die URL unten sorgfältig auf Fehler prüfen, etwa auf ein fehlendes oder zusätzliches /v1",
      placeholder: "Bitte API-URL eingeben …",
    },
    api_key: {
      title: "API-Schlüssel",
      description:
        "API-Schlüssel eingeben, z. B. sk-d0daba12345678fd8eb7b8d31c123456. Mehrere Schlüssel zeilenweise für abwechselnde Nutzung.",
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
