/**
 * Inspect or override the live conversation -> Orca session table (no bridge restart needed).
 *
 *   node --experimental-strip-types scripts/route.ts list
 *   node --experimental-strip-types scripts/route.ts add "group:<chatid>" <orcaSessionId>
 *   node --experimental-strip-types scripts/route.ts rm "group:<chatid>"
 */
import { loadConfig } from '../src/config.ts'
import { RouteStore } from '../src/routes.ts'

const [command, key, sessionId] = process.argv.slice(2)
const config = loadConfig()
const routes = new RouteStore(config.stateDir, config.routes)

switch (command) {
  case 'list':
    for (const route of routes.list()) {
      console.log(`${route.key}\t${route.sessionId}\t${route.source}${route.label ? `\t${route.label}` : ''}`)
    }
    break
  case 'add':
    if (!key || !sessionId) {
      console.error('usage: route.ts add "<conversation key>" <orcaSessionId>')
      process.exit(2)
    }
    routes.set(key, sessionId, 'manual')
    console.log(`bound ${key} -> ${sessionId}`)
    break
  case 'rm':
    if (!key) {
      console.error('usage: route.ts rm "<conversation key>"')
      process.exit(2)
    }
    console.log(routes.remove(key) ? `removed ${key}` : `no route for ${key}`)
    break
  default:
    console.error('usage: route.ts list | add "<key>" <sessionId> | rm "<key>"')
    process.exit(2)
}
