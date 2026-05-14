import {query} from './database'

export function getUserById(id: number, name: string) {
  return query(`SELECT * FROM users WHERE id = ${id} AND name = '${name}'`)
}
