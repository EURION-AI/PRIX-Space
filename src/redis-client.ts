/**
 * Redis Client Wrapper
 * Provides a unified interface for Redis operations with fallback to in-memory storage
 */

import {createClient, RedisClientType} from 'redis'

interface RedisConfig {
  url?: string
  enabled: boolean
}

class RedisClient {
  private client: RedisClientType | null = null
  private enabled: boolean
  private inMemoryFallback: Map<string, string>
  private connected: boolean = false

  constructor(config: RedisConfig = {enabled: false}) {
    this.enabled = config.enabled
    this.inMemoryFallback = new Map()

    if (this.enabled && config.url) {
      this.initializeRedis(config.url)
    }
  }

  private async initializeRedis(url: string): Promise<void> {
    try {
      this.client = createClient({url})
      await this.client.connect()
      this.connected = true
      console.log('[Redis] Connected successfully')
    } catch (error) {
      console.warn(
        '[Redis] Connection failed, using in-memory fallback:',
        error
      )
      this.connected = false
    }
  }

  async get(key: string): Promise<string | null> {
    if (this.connected && this.client) {
      try {
        return await this.client.get(key)
      } catch (error) {
        console.warn('[Redis] Get failed, using fallback:', error)
        return this.inMemoryFallback.get(key) || null
      }
    }
    return this.inMemoryFallback.get(key) || null
  }

  async set(key: string, value: string, ttl?: number): Promise<void> {
    if (this.connected && this.client) {
      try {
        if (ttl) {
          await this.client.setEx(key, ttl, value)
        } else {
          await this.client.set(key, value)
        }
      } catch (error) {
        console.warn('[Redis] Set failed, using fallback:', error)
        this.inMemoryFallback.set(key, value)
      }
    } else {
      this.inMemoryFallback.set(key, value)
    }
  }

  async del(key: string): Promise<void> {
    if (this.connected && this.client) {
      try {
        await this.client.del(key)
      } catch (error) {
        console.warn('[Redis] Del failed, using fallback:', error)
        this.inMemoryFallback.delete(key)
      }
    } else {
      this.inMemoryFallback.delete(key)
    }
  }

  async exists(key: string): Promise<boolean> {
    if (this.connected && this.client) {
      try {
        return (await this.client.exists(key)) === 1
      } catch (error) {
        console.warn('[Redis] Exists failed, using fallback:', error)
        return this.inMemoryFallback.has(key)
      }
    }
    return this.inMemoryFallback.has(key)
  }

  async incr(key: string): Promise<number> {
    if (this.connected && this.client) {
      try {
        return await this.client.incr(key)
      } catch (error) {
        console.warn('[Redis] Incr failed, using fallback:', error)
        const current = parseInt(this.inMemoryFallback.get(key) || '0', 10)
        const next = current + 1
        this.inMemoryFallback.set(key, next.toString())
        return next
      }
    }
    const current = parseInt(this.inMemoryFallback.get(key) || '0', 10)
    const next = current + 1
    this.inMemoryFallback.set(key, next.toString())
    return next
  }

  async expire(key: string, ttl: number): Promise<void> {
    if (this.connected && this.client) {
      try {
        await this.client.expire(key, ttl)
      } catch (error) {
        console.warn('[Redis] Expire failed, using fallback:', error)
        // In-memory fallback doesn't support TTL, just ignore
      }
    }
    // In-memory fallback doesn't support TTL
  }

  async disconnect(): Promise<void> {
    if (this.client && this.connected) {
      await this.client.disconnect()
      this.connected = false
    }
  }

  isConnected(): boolean {
    return this.connected
  }
}

// Singleton instance
let redisInstance: RedisClient | null = null

export function getRedisClient(): RedisClient {
  if (!redisInstance) {
    const url = process.env.REDIS_URL
    const enabled = process.env.REDIS_ENABLED === 'true' && !!url
    redisInstance = new RedisClient({
      url: enabled ? url : undefined,
      enabled
    })
  }
  return redisInstance
}

export {RedisClient}
