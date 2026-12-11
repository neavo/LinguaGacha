import type { zh_cn_model_page } from "../zh-CN/model-page";
import type { LocaleMessageSchema } from "../../types";

export const pt_br_model_page = {
  antigravity: {
    configure: "Clique para configurar",
    checking: "Verificando …",
    setup_instruction:
      "Primeiro instale a Antigravity CLI e faça login …\nDepois reinicie o LinguaGacha para ativar o provedor Antigravity …",
  },
  auth: {
    open_login_page: "Abrir página de login",
    copy_link: "Copiar link",
    copied: "Copiado",
    success: "Conectado",
    login: "Clique para entrar",
    logout: "Sair",
  },
  title: "Gerenciamento de modelos",
  category: {
    search: {
      description:
        "Provedores de pesquisa na web integrados; após a configuração, o AGENT pode consultar por conta própria as informações necessárias para as tarefas",
    },
    llm_preset: {
      description:
        "Provedores de modelos especializados integrados ao aplicativo, utilizáveis como {USAGES}",
    },
    llm_user: {
      description:
        "Provedores de modelos de uso geral que você gerencia, utilizáveis como {USAGES}",
    },
  },
  action: {
    open_download_page: "Abrir página de download",
    settings: "Configurações",
    reset: "Redefinir",
    delete: "Excluir",
    delete_model: "Excluir modelo",
    copy: "Duplicar",
    edit: "Editar",
    add_manual: "Entrada manual",
    add_from_list: "Selecionar da lista",
    concurrency_limit: "Limites de concorrência",
    advanced_settings: "Configurações avançadas",
    test: "Testar",
    test_model: "Testar modelo",
  },
  dialog: {
    selector: {
      search_placeholder: "Filtrar …",
      empty: "Sem dados válidos …",
      added: "Adicionado",
    },
  },
  confirm: {
    logout: { description: "Confirma a saída da conta …?" },
    delete: {
      description: "Confirma a exclusão do provedor …?",
    },
    delete_model: {
      description: "Confirma a exclusão do modelo …?",
    },
    reset: {
      description: "Confirma a redefinição do provedor …?",
    },
  },
  feedback: {
    search_api_key_not_configured: "Configure primeiro a chave de API deste provedor de pesquisa.",
    protocol_changed_check_api_url:
      "Protocolo alterado. Verifique se a URL da API precisa ser atualizada …",
    delete_last_provider: "Mantenha pelo menos um provedor …",
    delete_last_model: "Mantenha pelo menos um modelo …",
    agent_limits_adjusted: "Configurações inválidas foram ajustadas para valores válidos …",
    api_url_required: "Insira uma URL da API",
    api_key_invalid: "Insira uma chave de API em uma única linha",
    model_id_required: "Insira um ID de modelo",
    model_id_duplicated: "ID de modelo duplicado",
    integer_range_invalid: "Insira um número inteiro entre {MIN} e {MAX}",
    decimal_range_invalid: "Insira um número entre {MIN} e {MAX}",
    json_format_error: "Erro no formato JSON. Insira um objeto JSON válido …",
    test_failed: "Falha ao testar o modelo. Tente novamente mais tarde …",
  },
  fields: {
    docs: { title: "Documentação oficial" },
    protocol: {
      title: "Protocolo da API",
      description: "Protocolo de requisição usado por este provedor",
    },
    models: {
      title: "Modelos",
      auto: "Auto",
    },
    speed: {
      ultrafast: "UltraFast",
      default_description:
        "Deixa o nível de velocidade não especificado e usa o padrão da plataforma.",
      title: "Nível de velocidade",
      description:
        "Define o nível de velocidade do modelo. O provedor determina se terá efeito. Cobranças adicionais podem se aplicar.",
      standard: "Padrão",
      fast: "Rápido",
      default: "Manter padrão",
    },
    context_window: {
      title: "Janela de contexto do modelo",
      description:
        "Atributo do modelo; use com cautela, valores inválidos podem causar erros, em tokens, 0 = Automático",
    },
    max_output_tokens: {
      title: "Comprimento máximo de saída do modelo",
      description:
        "Atributo do modelo; use com cautela, valores inválidos podem causar erros, em tokens, 0 = Automático",
    },
    name: {
      title: "Nome de exibição",
      description: "Usado para identificação no aplicativo",
      placeholder: "Digite um nome de exibição …",
    },
    api_url: {
      title: "URL da API",
      description: "URL de requisição {URL}",
      placeholder: "Digite a URL da API …",
    },
    api_key: {
      title: "Chave de API",
      description: "Insira a chave de API deste provedor",
      placeholder: "Digite a chave de API …",
    },
    model_id: {
      title: "Identificador do modelo",
      description: "Identificador de modelo remoto enviado ao provedor",
      placeholder: "Digite o identificador do modelo …",
    },
    thinking: {
      title: "Nível de raciocínio",
      description:
        "Configura o comportamento de raciocínio do modelo, afetando o tempo e consumo de tokens",
    },
    input_token_limit: {
      title: "Tamanho do bloco de tradução em lote",
      description: "Controla o tamanho do texto original enviado em cada tarefa, em tokens",
    },
    output_token_limit: {
      title: "Limite de saída de requisições em lote",
      description:
        "Impede que saídas infinitas travem filas de requisições e tradução em lote, em tokens, 0 = Automático",
    },
    rpm_limit: {
      title: "Limite de requisições por minuto (RPM)",
      description: "Limita requisições por minuto deste modelo, 0 = Automático",
    },
    concurrency_limit: {
      title: "Limite de tarefas simultâneas",
      description: "Limita tarefas simultâneas deste modelo, 0 = Automático",
    },
    top_p: {
      title: "top_p",
      description: "Tenha cuidado, valores inválidos podem causar erros",
    },
    temperature: {
      title: "temperature",
      description: "Tenha cuidado, valores inválidos podem causar erros",
    },
    extra_headers: {
      title: "Cabeçalhos de requisição personalizados",
      description:
        "Configure com cautela; valores incorretos podem causar resultados anormais ou erros de requisição",
      placeholder: 'Exemplo: {"Authorization": "Bearer xxx"}',
    },
    extra_body: {
      title: "Corpo de requisição personalizado",
      description:
        "Configure com cautela; valores incorretos podem causar resultados anormais ou erros de requisição",
      placeholder: 'Exemplo: {"seed": 42}',
    },
  },
} satisfies LocaleMessageSchema<typeof zh_cn_model_page>;
