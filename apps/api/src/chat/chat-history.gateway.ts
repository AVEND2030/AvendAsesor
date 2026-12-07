export type ChatReplyRole = 'assistant' | 'clarification' | 'no_evidence';

export interface ActiveChatModule {
  code: string;
  description: string | null;
  id: string;
  name: string;
  parentModuleId: string | null;
  sortOrder: number;
}

export interface ChatCitationInput {
  chunkId: string;
  crossModule?: boolean;
  moduleId: string | null;
  relevanceScore: number;
  sourceId: string;
}

export interface ChatContextMessage {
  content: string;
  id?: string;
  inReplyToMessageId?: string | null;
  role: ChatReplyRole | 'user';
}

export interface ChatConversationContext {
  conversationId: string;
  messages: ChatContextMessage[];
  selectedModuleId: string | null;
}

export interface ChatConversationSnapshot {
  conversationId: string;
  /** Última consulta efectiva, que puede diferir de lo escrito en el mensaje visible. */
  lastQuestion?: string;
  messages: ChatContextMessage[];
  selectedModuleId: string | null;
}

export interface ChatSourceDownload {
  expiresAt: string;
  sourceId: string;
  url: string;
}

export interface ChatCatalogDocumentDownload {
  expiresAt: string;
  url: string;
  versionId: string;
}

export interface FaqMemoryObservationInput {
  questionFingerprint: string;
}

export interface ChatConversationSummary {
  createdAt: string;
  id: string;
  /** Última pregunta de la conversación; el título conserva la primera. */
  lastQuestion: string | null;
  selectedModuleId: string | null;
  /** Snapshot del módulo/submódulo elegido al crear la conversación. */
  selectedModuleName: string | null;
  selectedModuleParentId: string | null;
  selectedModuleParentName: string | null;
  title: string | null;
  updatedAt: string;
}

export interface DeletedChatConversation {
  deletedAt: string;
  id: string;
}

export interface ChatTurnStart {
  conversationId: string;
  userMessageId: string;
}

export interface ChatTurnCompletion {
  answerMessageId: string;
}

export interface ChatHistoryGateway {
  beginTurn(input: {
    conversationId: string | null;
    question: string;
    /** Pregunta efectiva resuelta para persistir junto al mensaje literal. */
    effectiveQuestion?: string | null;
    selectedModuleId: string | null;
    userId: string;
  }): Promise<ChatTurnStart>;
  completeTurn(input: {
    answer: string;
    conversationId: string;
    faqMemory: FaqMemoryObservationInput | null;
    detectedModuleId?: string | null;
    detectedSubmoduleId?: string | null;
    qualityExcerpts?: Partial<
      Record<
        'citation_insufficient' | 'support_insufficient' | 'support_partial',
        string
      >
    >;
    qualitySignals?: string[];
    replyRole: ChatReplyRole;
    retrievalScope?: 'archived_explicit' | 'current' | 'historical';
    sources: ChatCitationInput[];
    topRelevanceScore: number | null;
    unansweredReason: 'ambiguous_request' | 'insufficient_evidence' | null;
    userId: string;
    userMessageId: string;
  }): Promise<ChatTurnCompletion>;
  recordTechnicalFailure(input: {
    conversationId: string;
    errorCode: string;
    userId: string;
    userMessageId: string;
  }): Promise<void>;
  getConversation(input: {
    conversationId: string;
    limit: number;
    userId: string;
  }): Promise<unknown>;
  getConversationContext(input: {
    characterLimit: number;
    conversationId: string;
    messageLimit: number;
    userId: string;
  }): Promise<ChatConversationContext>;
  /**
   * Mensajes completos (sin el recorte de 2.000 caracteres del contexto) y el
   * módulo guardado. Necesario para leer la propuesta del final de una
   * respuesta larga. Opcional para no romper adaptadores de prueba antiguos.
   */
  getConversationSnapshot?(input: {
    conversationId: string;
    limit: number;
    userId: string;
  }): Promise<ChatConversationSnapshot>;
  /**
   * Historial completo acotado (hasta el tope de `get_chat_conversation`) para
   * metapeticiones como «resume lo que hablamos». Opcional para no romper
   * adaptadores de prueba antiguos: el servicio cae al contexto acotado.
   */
  getConversationMessages?(input: {
    conversationId: string;
    limit: number;
    userId: string;
  }): Promise<ChatContextMessage[]>;
  createSourceDownloadUrl(input: {
    disposition: 'attachment' | 'inline';
    sourceId: string;
    ttlSeconds: number;
    userId: string;
  }): Promise<ChatSourceDownload>;
  createCatalogDocumentDownloadUrl(input: {
    documentVersionId: string;
    ttlSeconds: number;
    userId: string;
  }): Promise<ChatCatalogDocumentDownload>;
  deleteConversation(input: {
    conversationId: string;
    userId: string;
  }): Promise<DeletedChatConversation>;
  listActiveModules(): Promise<ActiveChatModule[]>;
  listConversations(input: {
    cursor: { id: string; updatedAt: string } | null;
    limit: number;
    userId: string;
  }): Promise<ChatConversationSummary[]>;
}
