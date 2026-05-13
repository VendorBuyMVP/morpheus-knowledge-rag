export type SourceType = 'apidocs' | 'gitbook' | 'github'

export type KnowledgeDomain =
  | 'api'
  | 'infohub'
  | 'tokenomics'
  | 'marketplace'
  | 'smart-contracts'
  | 'builders'
  | 'mrc'
  | 'security'
  | 'faq'
  | 'github'

export type KnowledgeDocKind =
  | 'overview'
  | 'guide'
  | 'reference'
  | 'contract'
  | 'changelog'
  | 'deployed-contracts'
  | 'integration'
  | 'proposal'
  | 'faq'

export interface KnowledgeDocument {
  id: string
  title: string
  url: string
  text: string
  sourceType: SourceType
  path?: string
  domain: KnowledgeDomain
  docKind: KnowledgeDocKind
  protocol?: string
  version?: string
}

export interface QuerySource {
  title: string
  url: string
  excerpt: string
  score?: number
  sourceType: SourceType
  path?: string
  domain?: KnowledgeDomain
  docKind?: KnowledgeDocKind
  protocol?: string
  version?: string
}

export interface QueryRequest {
  query: string
  topK?: number
  domainHints?: KnowledgeDomain[]
  preferredDocKinds?: KnowledgeDocKind[]
  protocolHint?: string
  versionHint?: string
}

export interface QueryResult {
  query: string
  snippets: string[]
  sources: QuerySource[]
  totalSources: number
  warning?: string
  ingestedAt?: string
  appliedDomains?: KnowledgeDomain[]
  appliedDocKinds?: KnowledgeDocKind[]
  appliedProtocol?: string
  appliedVersion?: string
}
