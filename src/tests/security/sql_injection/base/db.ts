import {query} from './database'

export function getUserById(id: number) {
  return query(`SELECT * FROM users WHERE id = ${id}`)
}
