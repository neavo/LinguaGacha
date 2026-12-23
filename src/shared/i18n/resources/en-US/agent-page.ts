export const en_us_agent_page = {
  document: {
    conversation: "Conversation",
    open: "Open",
    save_as: "Save as",
  },
  link: {
    copy: "Copy link",
    copy_selection: "Copy selected text",
    jump_to_anchor: "Jump to anchor",
  },
  function_models: {
    title: "Submodels",
  },
  title: "AGENT",
  thinking: "Thinking",
  thinking_active: "Thinking",
  diagram: {
    render_failed: "Diagram rendering failed. Mermaid source is shown …",
  },
  markdown: {
    copy_code: "Copy code",
    download_code: "Download code",
    copy_table: "Copy table",
    download_table: "Download table",
    download_diagram: "Download diagram",
    copy_format: "Copy as {format}",
    download_format: "Download as {format}",
  },
  image: { title: "Image" },
  loading: "Restoring session …",
  empty: {
    message: "「Aibō」，what shall we do next  ( •̀ ᗜ •́ )つ▱",
    suggestions: {
      capabilities: "Introduce your capabilities",
      roleplay: "Start roleplay",
      extract_terminology: "Help me extract terminology",
      translate_full_text: "Help me translate the full text",
      review_translation: "Help me review and correct the translation",
    },
  },
  input: {
    placeholder: "Describe a task, or type @ to select a skill or instruction …",
    empty_project_placeholder: "Drop the files or folders you want to translate here …",
    edit_assistant_placeholder: "Edit the model response …",
    newline: "New line",
  },
  mention: {
    files: {
      workspace: "Workspace file",
      upload: "Upload",
      items: "{COUNT} entries",
      loading: "Loading file list …",
      error: "Failed to load file list …",
    },
    groups: { files: "Files", skills: "Skills", instructions: "Instructions" },
    instructions: {
      export_translation: {
        description:
          "Export documents, subtitles, game files and other outputs using the existing translations in the project",
      },
      update_file: {
        title: "Update files",
        description: "Update files while keeping translations, for novel or game content updates",
        request:
          "Update the corresponding project files with the following files and keep the existing translations:",
      },
      change_game_font: {
        description: "Change the font to support more languages or improve text rendering",
        font_file: "Font file:",
        game_path: "Game path:",
        request:
          "Change the game to the target font and follow these rules:\n1. If no font file is specified, use the app font\n2. If no game path is specified, change the game of the current project\n3. Ask the user only when you truly cannot determine what the task requires",
      },
      compact_context: {
        title: "Compact context",
        description: "Compact message history to free up available context space",
        unnecessary: "No message history to compact yet",
      },
    },
    no_matches: "No matching items …",
  },
  annotation: {
    add: "Add annotation",
    selected_text: "Text",
    user_comment: "Annotation",
    comment_placeholder: "Comment on the selected text …",
  },
  context_usage_warning: "Context will be compacted soon",
  usage: {
    input: "Input",
    output: "Output",
    cache_hit_rate: "Cache hit rate",
    context_window: "Context window",
  },
  question: {
    remaining: "{time} remaining",
    custom: "Custom",
    custom_placeholder: "Enter a custom answer …",
  },
  compaction: {
    running: "Compacting context",
    success: "Context compacted successfully",
    error: "Context compaction failed",
    stopped: "Context compaction stopped",
    retry: "Context compaction failed · Click to retry",
  },
  action: {
    help: "Help",
    fork: "Fork",
    send: "Send",
    stop: "Stop",
    applying: "Applying project changes; this cannot be stopped until completion",
    new_task: "New task",
    add_file: "Files",
    common_instructions: "Instructions",
    continue: "Continue",
    edit: "Edit",
    copy: "Copy",
    copied: "Copied",
    follow_latest: "Follow latest",
  },
  editing: {
    user: "Editing your message",
    assistant: "Editing the model response",
    queue: "Editing queued message",
  },
  queue: {
    send_now: "Send now",
    sending: "Sending",
    delete: "Delete message",
    full: "Message queue full · {count}/{limit}",
  },
  confirm: {
    fork: "Create a new conversation by forking from this response?",
    new_task: "Confirm starting a new conversation task and clearing the current conversation …?",
    thinking_off:
      "AGENT task intelligence will be significantly reduced when model thinking is disabled. Confirm continuing …?",
  },
  status: {
    question: "Question",
    running: "Processing",
    success: "Completed",
    error: "Failed",
    stopped: "Stopped",
  },
  doing: { current: "Working on" },
  tool: {
    input: "Input",
    output: "Output",
  },
  subagent: {
    empty: "No active subagents",
    back_to_conversation: "Back to conversation",
    work_dir: "Work directory",
    personas: {
      yuzu: "Yuzu",
      serena: "Serena",
      rin: "Rin",
      ruri: "Ruri",
    },
  },
  round: {
    no_message_text: "No message text",
    running: "Processing for {duration}",
    success: "Completed · {duration}",
    error: "Failed · {duration}",
    stopped: "Stopped · {duration}",
  },
  upload: { failed: "Upload failed", image_limit: "A message can include up to {count} images" },
  file_saved: "File saved",
  error: {
    invalid_file_path: "Invalid file path …",
    question: "Could not submit your decision. Please try again …",
    restore: "The session could not be restored. Try again …",
    connection: "Connection interrupted. Waiting to reconnect …",
    send: "Message could not be sent. Your draft was preserved …",
    continue: "The task could not continue. Try again …",
    queue_send: "The message could not be sent now. It remains queued …",
    stop: "The task could not be stopped. Try again …",
    compact: "The context could not be compacted. Try again …",
  },
  unavailable: {
    restoring: "Restoring the session",
    runtime_busy: "Another task is running",
    settling: "Finishing the current task",
  },
  star_prompt: {
    action: "✨ Star me! ( •̀ ᗜ •́ )つ✮",
    description:
      "Your little star ✨ means a lot to LinguaGacha …!\nIf it felt handy, please light up a Star on the GitHub project page …!",
    never_remind: "Don't remind again",
    open_github: "Go to GitHub",
  },
  mascot: {
    celebrate: {
      a: "Mission accomplished!",
      b: "All done, Aibō~",
      c: "Hmph, piece of cake!",
      d: "You can always count on me!",
    },
    happy: {
      a: "Mmm… one more pat is fine",
      b: "What is it, Aibō~",
      c: "Hehe~",
    },
    pout: {
      a: "Hey, stop poking me!",
      b: "I-I'm not blushing!",
      c: "Poke me again and I'll ignore you, hmph!",
    },
    bump: {
      a: "Whoa~",
      b: "Ouch, almost bumped my head!",
      c: "Throw me gently, Aibō~",
    },
    dizzy: {
      a: "Ugh… everything's spinning…",
      b: "Aibō, that was way too high!",
    },
    working: {
      a: "Hmm… let me figure out the best way~",
      b: "Working on it carefully, hang tight~",
      c: "No rush, Aibō, leave it to me~",
    },
    batch_working: {
      a: "Translating at full speed!",
      b: "One after another, making steady progress~",
      c: "Hmph, a batch like this is nothing!",
    },
    tips: {
      search_model: {
        a: "💡 Set up a search model so I can look things up online for you~",
        b: "💡 Give me a search model and I'll nail character names and lore way more accurately!",
      },
      media_model: {
        a: "💡 Set Gemini or similar as the media model for even better audio & video results~",
        b: "💡 Set the media model to Gemini and I'll recognize audio & video way more accurately!",
      },
    },
  },
} as const;
