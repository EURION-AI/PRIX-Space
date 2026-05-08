import {AsyncLocalStorage} from 'async_hooks'

export interface PRIXContext {
  probotContext: any
  octokit: any
  repo: {
    owner: string
    repo: string
  }
  workingDir?: string
}

export const als = new AsyncLocalStorage<PRIXContext>()

export const getCurrentContext = (): PRIXContext | undefined => {
  return als.getStore()
}

export const getSafeOctokit = (): any => {
  return als.getStore()?.octokit
}

export const getSafeRepo = () => {
  return als.getStore()?.repo
}

export const octokit: any = new Proxy({} as any, {
  get(target, prop) {
    const store = als.getStore()
    if (store?.octokit && typeof prop === 'string') {
      return store.octokit[prop as keyof typeof store.octokit]
    }
    return undefined
  }
})

export const repo: any = new Proxy({} as any, {
  get(target, prop) {
    const store = als.getStore()
    if (store?.repo && typeof prop === 'string') {
      return store.repo[prop as keyof typeof store.repo]
    }
    return undefined
  }
})

export const context: any = new Proxy({} as any, {
  get(target, prop) {
    const store = als.getStore()
    if (store?.probotContext && typeof prop === 'string') {
      return store.probotContext[prop as keyof typeof store.probotContext]
    }
    return undefined
  }
})
