import { config } from './config.js'
import type { KnowledgeDocument } from './types.js'

interface RepoRef {
  owner: string
  repo: string
}

function parseRepo(repoUrl: string): RepoRef | null {
  const match = repoUrl.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git|\/)?$/i)

  if (!match) {
    return null
  }

  return {
    owner: match[1],
    repo: match[2],
  }
}

function githubHeaders() {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'ask-morphy-rag',
  }

  if (config.githubToken) {
    headers.Authorization = `Bearer ${config.githubToken}`
  }

  return headers
}

function isSupportedRepoDocument(path: string) {
  const lowerPath = path.toLowerCase()
  const isTextExtension =
    lowerPath.endsWith('.md') ||
    lowerPath.endsWith('.mdx') ||
    lowerPath.endsWith('.txt')

  if (!isTextExtension) {
    return false
  }

  return (
    lowerPath === 'readme.md' ||
    lowerPath.startsWith('docs/') ||
    lowerPath.startsWith('doc/') ||
    lowerPath.startsWith('.github/') ||
    lowerPath.includes('/readme.md') ||
    lowerPath.includes('changelog')
  )
}

function classifyGithubDocKind(path: string): KnowledgeDocument['docKind'] {
  const lowerPath = path.toLowerCase()

  if (lowerPath.includes('changelog')) {
    return 'changelog'
  }

  if (lowerPath.includes('readme')) {
    return 'overview'
  }

  return 'reference'
}

async function fetchJson<T>(url: string) {
  const response = await fetch(url, {
    headers: githubHeaders(),
  })

  if (!response.ok) {
    throw new Error(`GitHub request failed: ${response.status} ${response.statusText}`)
  }

  return (await response.json()) as T
}

async function fetchText(url: string) {
  const response = await fetch(url)

  if (!response.ok) {
    throw new Error(`GitHub raw request failed: ${response.status} ${response.statusText}`)
  }

  return response.text()
}

export async function loadGithubKnowledgeDocuments(): Promise<KnowledgeDocument[]> {
  const documents: KnowledgeDocument[] = []

  for (const repoUrl of config.githubRepos) {
    const parsedRepo = parseRepo(repoUrl)

    if (!parsedRepo) {
      continue
    }

    const repoMeta = await fetchJson<{ default_branch: string }>(
      `https://api.github.com/repos/${parsedRepo.owner}/${parsedRepo.repo}`,
    )
    const branch = repoMeta.default_branch
    const tree = await fetchJson<{ tree: Array<{ path: string; type: string }> }>(
      `https://api.github.com/repos/${parsedRepo.owner}/${parsedRepo.repo}/git/trees/${branch}?recursive=1`,
    )

    const files = tree.tree
      .filter(entry => entry.type === 'blob' && isSupportedRepoDocument(entry.path))
      .slice(0, config.githubMaxFilesPerRepo)

    for (const file of files) {
      const rawUrl = `https://raw.githubusercontent.com/${parsedRepo.owner}/${parsedRepo.repo}/${branch}/${file.path}`
      const text = await fetchText(rawUrl)

      documents.push({
        id: `github:${parsedRepo.owner}/${parsedRepo.repo}:${file.path}`,
        title: `${parsedRepo.owner}/${parsedRepo.repo} — ${file.path}`,
        url: `https://github.com/${parsedRepo.owner}/${parsedRepo.repo}/blob/${branch}/${file.path}`,
        text,
        sourceType: 'github',
        path: file.path,
        domain: 'github',
        docKind: classifyGithubDocKind(file.path),
        protocol: undefined,
        version: undefined,
      })
    }
  }

  return documents
}
