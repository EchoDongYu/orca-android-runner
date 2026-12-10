import { defineCheck } from 'orca/testing'

export default defineCheck({
  noWorkspace: {
    results: {
      'workspace.readContext': null,
      'workspace.list': { workspaces: [], truncated: false }
    }
  }
})
