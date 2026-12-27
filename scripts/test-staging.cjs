// Dedicated opt-in URL only. The SQL test also rolls back its own fixture subtransaction.
const {Client} = require('pg')
const {readFileSync} = require('node:fs')
const {join} = require('node:path')
async function main() {
  const ref = 'ctgazscenupzczoyypsv'
  const uri = new URL(process.env.PRIX_STAGING_TEST_URL || 'about:blank')
  if (
    !['postgresql:', 'postgres:'].includes(uri.protocol) ||
    !(
      uri.hostname === 'db.' + ref + '.supabase.co' ||
      (uri.hostname.endsWith('.pooler.supabase.com') && uri.username.endsWith('.' + ref))
    )
  ) {
    throw new Error('Set PRIX_STAGING_TEST_URL to the dedicated PRIX staging database URL')
  }
  uri.search = ''
  const client = new Client({
    connectionString: uri.href,
    ssl: {rejectUnauthorized: true, ca: process.env.SUPABASE_CA_CERT?.replace(/\\n/g, '\n')},
    connectionTimeoutMillis: 5000
  })
  await client.connect()
  try {
    await client.query('BEGIN')
    await client.query("SET LOCAL statement_timeout='15s'")
    await client.query(readFileSync(join(__dirname, '../supabase/tests/entitlements.sql'), 'utf8'))
    await client.query(readFileSync(join(__dirname, '../supabase/tests/verification.sql'), 'utf8'))
    console.log('Staging entitlement checks passed')
  } finally {
    try {
      await client.query('ROLLBACK')
    } finally {
      await client.end()
    }
  }
}
main().catch(e => {
  console.error('Staging test failed', e.code || 'Check PRIX_STAGING_TEST_URL and TLS configuration')
  process.exitCode = 1
})
