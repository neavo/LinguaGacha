export const pt_br_agent_page = {
  document: {
    open: "Abrir",
    save_as: "Salvar como",
  },
  link: {
    copy: "Copiar link",
    copy_selection: "Copiar texto selecionado",
    jump_to_anchor: "Ir para a âncora",
  },
  function_models: {
    title: "Submodelos",
  },
  title: "AGENT",
  thinking: "Raciocínio",
  thinking_active: "Pensando",
  diagram: {
    render_failed: "Falha ao renderizar diagrama. Exibindo código-fonte Mermaid …",
  },
  markdown: {
    copy_code: "Copiar código",
    download_code: "Baixar código",
    copy_table: "Copiar tabela",
    download_table: "Baixar tabela",
    download_diagram: "Baixar diagrama",
    copy_format: "Copiar como {format}",
    download_format: "Baixar como {format}",
  },
  image: { title: "Imagem" },
  loading: "Restaurando sessão …",
  empty: {
    message: "「Aibō」, o que faremos agora?  ( •̀ ᗜ •́ )つ▱",
    suggestions: {
      capabilities: "Apresente suas capacidades",
      roleplay: "Iniciar roleplay",
      extract_terminology: "Ajude-me a extrair termos",
      translate_full_text: "Ajude-me a traduzir o texto completo",
      review_translation: "Ajude-me a revisar e corrigir a tradução",
    },
  },
  input: {
    placeholder: "Descreva uma tarefa ou digite @ para selecionar uma habilidade ou instrução …",
    empty_project_placeholder: "Arraste para cá os arquivos ou pastas que deseja traduzir …",
    edit_assistant_placeholder: "Editar a resposta do modelo …",
    newline: "Nova linha",
  },
  mention: {
    files: {
      workspace: "Arquivo do espaço de trabalho",
      upload: "Enviado",
      items: "{COUNT} entradas",
      loading: "Carregando lista de arquivos …",
      error: "Falha ao carregar lista de arquivos …",
    },
    groups: { files: "Arquivos", skills: "Habilidades", instructions: "Instruções" },
    instructions: {
      export_translation: {
        description:
          "Exporte documentos, legendas, arquivos de jogos e outros resultados usando as traduções existentes no projeto",
      },
      update_file: {
        title: "Atualizar arquivos",
        description:
          "Atualiza arquivos preservando traduções, para atualizações de novels ou jogos",
        request:
          "Atualize os arquivos correspondentes do projeto com os arquivos a seguir, preservando as traduções existentes:",
      },
      change_game_font: {
        description:
          "Altera a fonte para suportar mais idiomas ou melhorar a renderização do texto",
        font_file: "Arquivo de fonte:",
        game_path: "Caminho do jogo:",
        request:
          "Altere a fonte do jogo para a fonte desejada e siga estas regras:\n1. Se nenhum arquivo de fonte for especificado, use a fonte do aplicativo\n2. Se nenhum caminho de jogo for especificado, altere o jogo do projeto atual\n3. Pergunte ao usuário apenas quando realmente não for possível determinar o que a tarefa exige",
      },
      compact_context: {
        title: "Compactar contexto",
        description: "Compacta o histórico de mensagens para liberar espaço de contexto disponível",
        unnecessary: "Ainda não há histórico de mensagens para compactar",
      },
    },
    no_matches: "Nenhum item correspondente …",
  },
  annotation: {
    add: "Adicionar anotação",
    selected_text: "Texto",
    user_comment: "Anotação",
    comment_placeholder: "Comente sobre o texto selecionado …",
  },
  context_usage_warning: "O contexto será compactado em breve",
  usage: {
    input: "Entrada",
    output: "Saída",
    cache_hit_rate: "Taxa de acerto de cache",
    context_window: "Janela de contexto",
  },
  question: {
    remaining: "{time} restantes",
    custom: "Personalizado",
    custom_placeholder: "Digite uma resposta personalizada …",
  },
  compaction: {
    running: "Compactando contexto",
    success: "Contexto compactado com sucesso",
    error: "Falha na compactação do contexto",
    stopped: "Compactação do contexto interrompida",
    retry: "Falha na compactação do contexto · Clique para tentar novamente",
  },
  action: {
    help: "Ajuda",
    fork: "Bifurcar",
    send: "Enviar",
    stop: "Parar",
    applying: "Aplicando alterações do projeto; isso não pode ser interrompido até a conclusão",
    new_task: "Nova tarefa",
    add_file: "Arquivos",
    common_instructions: "Instruções",
    continue: "Continuar",
    edit: "Editar",
    copy: "Copiar",
    copied: "Copiado",
    follow_latest: "Acompanhar mais recente",
  },
  editing: {
    user: "Editando sua mensagem",
    assistant: "Editando a resposta do modelo",
    queue: "Editando mensagem na fila",
  },
  queue: {
    send_now: "Enviar agora",
    sending: "Enviando",
    delete: "Excluir mensagem",
    full: "Fila de mensagens cheia · {count}/{limit}",
  },
  confirm: {
    fork: "Criar uma nova conversa bifurcando a partir desta resposta?",
    new_task: "Confirma iniciar uma nova tarefa de conversa e limpar a conversa atual …?",
    thinking_off:
      "A inteligência do AGENT nas tarefas cai significativamente com o raciocínio do modelo desativado. Confirma continuar …?",
  },
  status: {
    question: "Pergunta",
    running: "Processando",
    success: "Concluído",
    error: "Falhou",
    stopped: "Interrompido",
  },
  doing: { current: "Trabalhando em" },
  tool: {
    input: "Entrada",
    output: "Saída",
  },
  main_agent: "Agente principal",
  subagent: {
    title: "Subagente",
    personas: {
      yuzu: "Yuzu",
      serena: "Serena",
      rin: "Rin",
      ruri: "Ruri",
    },
  },
  round: {
    no_message_text: "Sem texto na mensagem",
    running: "Processando há {duration}",
    success: "Concluído · {duration}",
    error: "Falhou · {duration}",
    stopped: "Interrompido · {duration}",
  },
  upload: {
    failed: "Falha no envio",
    image_limit: "Cada mensagem pode incluir até {count} imagens",
  },
  file_saved: "Arquivo salvo",
  error: {
    invalid_file_path: "Caminho de arquivo inválido …",
    question: "Não foi possível enviar sua decisão. Tente novamente …",
    restore: "A sessão não pôde ser restaurada. Tente novamente …",
    connection: "Conexão interrompida. Aguardando reconexão …",
    send: "A mensagem não pôde ser enviada. Seu rascunho foi preservado …",
    continue: "A tarefa não pôde continuar. Tente novamente …",
    queue_send: "A mensagem não pôde ser enviada agora. Permanece na fila …",
    stop: "A tarefa não pôde ser interrompida. Tente novamente …",
    compact: "O contexto não pôde ser compactado. Tente novamente …",
  },
  unavailable: {
    restoring: "Restaurando a sessão",
    runtime_busy: "Outra tarefa está em execução",
    settling: "Finalizando a tarefa atual",
  },
  star_prompt: {
    action: "✨ Dê uma estrela! ( •̀ ᗜ •́ )つ✮",
    description:
      "Sua estrelinha ✨ é muito importante para o LinguaGacha …!\nSe achou útil, acenda uma Star na página do projeto no GitHub …!",
    never_remind: "Não lembrar novamente",
    open_github: "Ir para o GitHub",
  },
  mascot: {
    celebrate: {
      a: "Missão cumprida!",
      b: "Tudo pronto, Aibō~",
      c: "Pronto! Eis o poder de um Deus!",
      d: "Gotcha! Finalização perfeita, Aibō~",
    },
    happy: {
      a: "Hmm… mais um carinho tudo bem",
      b: "Que foi, Aibō~",
      c: "Você gosta muito mais de mim do que do Dragão Branco, né, Aibō~",
      d: "Humpf, esse é o laço entre nós dois, Aibō~",
    },
    pout: {
      a: "Ei, para de me cutucar!",
      b: "N-não estou corando!",
      c: "Cutuca de novo que eu fico de mal!",
      d: "Me cutuca de novo que eu revelo minha carta, humpf!",
    },
    bump: {
      a: "Aia~",
      b: "Opa, quase bati a cabeça!",
      c: "Me joga mais devagar, Aibō~",
      d: "Ufa… ainda bem que o Kuriboh segurou o golpe~",
    },
    dizzy: {
      a: "Ufa… tudo está girando…",
      b: "Aibō, isso foi alto demais!",
      c: "Para logo… meus PV já zeraram faz tempo…",
      d: "Ufa… próximo episódio: a queda da Lingua-chan…",
    },
    idle: {
      a: "O que vamos fazer agora, Aibō~",
      b: "Hmm… que tédio, vem fazer carinho em mim~",
      c: "Sempre a postos, Aibō~",
      d: "Agora é a sua vez, Aibō~",
      e: "Que calma… quer duelar comigo, Aibō~",
      f: "Vou baixar uma carta escondida e esperar sua jogada, Aibō~",
    },
    working: {
      a: "Hmm… deixa eu pensar no melhor jeito~",
      b: "Estou cuidando disso direitinho, só um instante~",
      c: "Sem pressa, Aibō, deixa comigo~",
      d: "Um por um, avançando firme~",
      e: "Trabalhando a todo vapor—olha só!",
      f: "Humpf, essa carga de trabalho é moleza!",
      g: "Descansa um pouco, Aibō, eu cuido do resto~",
      h: "Minha alma está em chamas, Aibō~",
      i: "Por enquanto ainda é o meu turno~",
      j: "Minha vez! Compro uma carta… e agora, qual é a jogada~",
      k: "Acredite no Coração das Cartas—digo, em mim, Aibō~",
      l: "Esmagar! Pulverizar! Aplaudir! Seguindo com tudo~",
      m: "Sem espiar—não estou inventando cartas… digo, bolando o plano~",
      n: "No meio do combo… toma um chá enquanto eu mando ver~",
    },
    tips: {
      search_model: {
        a: "💡 Configure um modelo de busca para eu pesquisar online e ajudar ainda mais~",
        b: "💡 Se me der um modelo de busca, vou acertar nomes e referências com muito mais precisão!",
      },
      media_model: {
        a: "💡 Defina o Gemini ou similar como modelo de mídia para resultados ainda melhores em áudio e vídeo~",
        b: "💡 Se definir o modelo de mídia como Gemini, vou reconhecer áudio e vídeo com muito mais precisão!",
      },
    },
  },
} as const;
