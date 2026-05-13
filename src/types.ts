export type SourceType = 'apidocs' | 'gitbook' | 'github'

export interface KnowledgeDocument {
  id: string
  title: string
  url: string
  text: string
  sourceType: SourceType
  path?: string
}

export interface QuerySource {
  title: string
  url: string
  excerpt: string
  score?: number
  sourceType: SourceType
  path?: string
}

export interface QueryResult {
  query: string
  snippets: string[]
  sources: QuerySource[]
  totalSources: number
  warning?: string
  ingestedAt?: string
}
