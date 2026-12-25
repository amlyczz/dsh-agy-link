import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RunRegistry } from '../../src/host/run-registry.ts'
import { defineAgyMirrorTool } from '../../src/provider/mirror/definition.ts'
import { defineAgyAskTool } from '../../src/host/ask-tool.ts'
import { defineAgyImageTool } from '../../src/host/image-tool.ts'
import { defineAgyMediaTool, defineAgyResearchTool } from '../../src/host/media-tools.ts'

test('issue #436: all registered agy DSH tools declare host: "independent" for DSH 0.3/0.4 Execution Host sessions', () => {
  const mirrorTool = defineAgyMirrorTool({ runs: new RunRegistry() })
  const askTool = defineAgyAskTool({
    catalog: () => ({ source: 'fallback', models: [], fetchedAt: 0 }),
  } as unknown as Parameters<typeof defineAgyAskTool>[0])
  const imageTool = defineAgyImageTool({
    imageService: () => { throw new Error('unused') },
  })
  const mediaTool = defineAgyMediaTool({
    mediaService: () => { throw new Error('unused') },
  })
  const researchTool = defineAgyResearchTool({
    mediaService: () => { throw new Error('unused') },
  })

  for (const tool of [mirrorTool, askTool, imageTool, mediaTool, researchTool]) {
    assert.equal(tool.host, 'independent', `${tool.name} must declare host: 'independent' (issue #436)`)
  }
})
