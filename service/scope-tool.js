import { UserError } from './shared.js'

export const QUERY_SCOPE_PARAM = {
  type: 'object', additionalProperties: false,
  description: 'MySQL: database. PostgreSQL: database and optional schema. ES: indices (names, aliases or patterns), optional timeField + lookbackMinutes. SQLite: table. SLS: project + logstore and optional lookbackMinutes.',
  properties: {
    database: { type: 'string' }, schema: { type: 'string' }, schemas: { type: 'array', items: { type: 'string' } },
    table: { type: 'string' }, indices: { type: 'array', items: { type: 'string' } }, timeField: { type: 'string' },
    project: { type: 'string' }, logstore: { type: 'string' }, lookbackMinutes: { type: 'integer', minimum: 1, maximum: 43200 },
  },
}

export function registerScopeTool(tools, service, wrap, datasource, queryScope, render) {
  tools.register({
    name: 'nl2sql_scope',
    description: 'Inspect a connection, browse accessible resources or set/reset the scope for this session only. For a one-off query pass queryScope directly to schema and query tools.',
    parameters: { type: 'object', required: ['action'], additionalProperties: false, properties: {
      action: { type: 'string', enum: ['current', 'list', 'use', 'reset'] }, datasource,
      kind: { type: 'string', enum: ['databases', 'schemas', 'indices', 'aliases', 'tables', 'projects', 'logstores'], description: 'Required for list.' },
      database: { type: 'string', description: 'PostgreSQL database for listing schemas.' }, project: { type: 'string', description: 'SLS project for listing logstores.' },
      queryScope, search: { type: 'string' }, offset: { type: 'integer', minimum: 0 },
    } },
    output: { schema: { type: 'object' }, render: (_a, v) => render(JSON.stringify(v)),
      presentationMeta: (args, v) => ['use', 'reset'].includes(args.action) ? { queryScopeChanged: true, datasourceId: v.datasourceId, queryScope: v.queryScope } : null },
    isConcurrencySafe: args => !['use', 'reset'].includes(args?.action),
    presentCall: args => ({ card: 'generic', title: ['use', 'reset'].includes(args?.action) ? '切换查询范围' : '查看查询范围', kind: ['use', 'reset'].includes(args?.action) ? 'edit' : 'read' }),
    execute: wrap(async (args, exec) => {
      const sessionId = exec.agent?.id
      const ds = service.datasourceForSession(sessionId, args.datasource)
      const base = { datasourceId: ds.id, datasource: ds.name, type: ds.type ?? 'mysql' }
      if (args.action === 'current') return { ...base, ...service.scopeFields(ds) }
      if (args.action === 'list') {
        const all = await service.discoverResources({ sessionId, datasourceId: ds.id, kind: args.kind, database: args.database, project: args.project })
        const needle = args.search?.trim().toLowerCase()
        const matches = needle ? all.filter(n => n.toLowerCase().includes(needle)) : all
        const start = args.offset ?? 0
        return { ...base, [args.kind]: matches.slice(start, start + 100), total: matches.length, nextOffset: start + 100 < matches.length ? start + 100 : null }
      }
      if (!['use', 'reset'].includes(args.action) || (args.action === 'use' && !args.queryScope)) throw new UserError('nl2sql/invalid', '请选择有效的查询范围')
      const info = await service.setQueryScope({ sessionId, datasourceId: ds.id, queryScope: args.action === 'reset' ? null : args.queryScope })
      return { ...base, queryScope: info.queryScope }
    }),
  })
}
