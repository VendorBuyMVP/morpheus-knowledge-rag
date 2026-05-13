import { ingestKnowledgeBase } from './knowledge.js'

async function main() {
  const result = await ingestKnowledgeBase()
  console.log(JSON.stringify(result, null, 2))
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
