import { zh_cn_model_page } from "../zh-CN/model-page";
import type { LocaleMessageSchema } from "../../types";

export const pt_br_model_page = {
  antigravity: {
    missing: "Instale a CLI do Antigravity e adicione agy ao PATH.",
    configure: "Clique para configurar",
    checking: "Verificando …",
    connected: "Conexão com a Antigravity CLI estabelecida",
    setup_instruction:
      "O aplicativo chama diretamente a Antigravity CLI local por ACP …\nPrimeiro instale a Antigravity CLI e entre na sua conta, depois reinicie o aplicativo …",
    login: "Execute agy ou agy acp --login no terminal para entrar e verifique novamente.",
    account_version: "Antigravity CLI v{VERSION}",
  },
  auth: {
    open_login_page: "Abrir página de login",
    copy_link: "Copiar link",
    copied: "Copiado",
    success: "Clique para entrar …",
    login: "Clique para entrar",
    logout: "Sair",
  },
  title: "Gerenciamento de modelos",
  category: {
    preset: {
      description: "Modelos predefinidos integrados ao aplicativo",
    },
    custom: { description: "Modelos conectados com uma chave de API ou um endereço local" },
  },
  copy_name: "{NAME}_cópia",
  action: {
    recheck: "Verificar novamente",
    open_download_page: "Abrir página de download",
    view_usage: "Ver uso",
    reset: "Redefinir modelo",
    delete: "Excluir modelo",
    copy: "Duplicar",
    basic_settings: "Configurações básicas",
    advanced_settings: "Configurações avançadas",
    input: "Entrada",
    fetch: "Buscar",
    test: "Testar",
  },
  dialog: {
    selector: {
      search_placeholder: "Filtrar …",
      empty: "Sem dados válidos …",
    },
  },
  confirm: {
    logout: { description: "Confirma a saída da conta …?" },
    delete: {
      description: "Confirma a exclusão do modelo …?",
    },
    reset: {
      description: "Confirma a redefinição do modelo …?",
    },
  },
  feedback: {
    copy_success: "{NAME} duplicado",
    delete_last_one: "Mantenha pelo menos um modelo em Meus modelos",
    agent_limits_adjusted: "Configurações inválidas foram ajustadas para valores válidos …",
    json_format_error: "Erro no formato JSON. Insira um objeto JSON válido …",
    test_failed: "Falha ao testar o modelo. Tente novamente mais tarde …",
  },
  fields: {
    account: {
      title: "Conta",
      description: "Conectado como {ACCOUNT}",
      disconnected: "Sessão encerrada",
    },
    protocol: {
      title: "Protocolo da API",
      description: "Protocolo de requisição usado nesta configuração de modelo",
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
      title: "Janela de contexto",
      description: "Aplica-se apenas às tarefas do AGENT; 0 = automático",
    },
    max_output_tokens: {
      title: "Comprimento máximo de saída",
      description: "Aplica-se apenas às tarefas do AGENT; 0 = automático",
    },
    name: {
      title: "Nome de exibição",
      description: "Identifica esta configuração de modelo no aplicativo",
      placeholder: "Digite um nome de exibição …",
    },
    api_url: {
      title: "URL da API",
      description:
        "Verifique a URL abaixo com atenção para evitar erros, como a falta ou excesso de /v1",
      placeholder: "Digite a URL da API …",
    },
    api_key: {
      title: "Chave de API",
      description: "Insira a chave de API deste provedor",
      placeholder: "Digite a chave de API …",
    },
    model_id: {
      title: "Identificador do modelo",
      description: "Identificador do modelo atual: {MODEL}",
      placeholder: "Digite o identificador do modelo …",
    },
    thinking: {
      title: "Nível de raciocínio",
      description:
        "Configura o comportamento de raciocínio do modelo, afetando o tempo e consumo de tokens",
    },
    input_token_limit: {
      title: "Limite de tokens de entrada",
      description: "Número máximo de tokens permitidos para a entrada de cada tarefa",
    },
    output_token_limit: {
      title: "Limite de tokens de saída",
      description: "Número máximo de tokens permitidos para a saída de cada tarefa, 0 = Automático",
    },
    rpm_limit: {
      title: "Limite de requisições por minuto (RPM)",
      description: "Limita quantas requisições este modelo pode enviar por minuto, 0 = Automático",
    },
    concurrency_limit: {
      fixed_default: "Com 0, o limite fica fixo em {COUNT} solicitações simultâneas.",
      title: "Limite de tarefas simultâneas",
      description: "Limita quantas tarefas este modelo pode executar em paralelo, 0 = Automático",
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
