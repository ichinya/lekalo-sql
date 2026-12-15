import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const read = file => JSON.parse(readFileSync(new URL(file,import.meta.url)));
const fixture = read('catalog.json');
const manifest = read('../lekalo.package.json');
const packageEntry = fileURLToPath(new URL('../' + manifest.command[1], import.meta.url));
const binary = process.env.LEKALO_SQL_GO_BIN ?? process.env.LEKALO_POSTGRES_GO_BIN;
const compare = 'storage.compare-types';
const introspect = 'storage.introspect-dialect';
const divergences = 'storage.divergences';
const postgresOnly = [
  'storage.matrix','storage.type','storage.assignment-cast','storage.ddl','storage.table',
  'storage.join','storage.default','storage.sequence','storage.index-name',
  'storage.render-statements','storage.normalize-default','storage.batch',
];
const requiredSqlMode = [
  'ERROR_FOR_DIVISION_BY_ZERO',
  'NO_ENGINE_SUBSTITUTION',
  'NO_ZERO_DATE',
  'NO_ZERO_IN_DATE',
  'STRICT_TRANS_TABLES',
];
const expectedDivergences = [
  {name: 'partialIndex', support: 'unsupported', note: 'generated column plus index substitute'},
  {name: 'jsonbOperators', support: 'partial', note: 'JSON_EXTRACT family; mariadb longtext plus JSON_VALID alias'},
  {name: 'timestamptz', support: 'unsupported', note: 'datetime(6) canonical; timestamp opt-in with session-tz conversion'},
  {name: 'sequences', support: 'partial', note: 'mariadb 10.3+ sequences; mysql auto_increment only'},
  {name: 'deferrableConstraints', support: 'unsupported', note: 'immediate checks only; FOREIGN_KEY_CHECKS is a session escape'},
  {name: 'transactionalDdl', support: 'unsupported', note: 'DDL is implicit-commit'},
  {name: 'returning', support: 'partial', note: 'mariadb 10.5+ partial; mysql unsupported'},
  {name: 'citext', support: 'partial', note: 'case-insensitive collation (_ci) substitute'},
  {name: 'arrays', support: 'unsupported', note: 'no array domain type; json encoding substitute'},
  {name: 'exclusionConstraints', support: 'unsupported', note: 'no exclusion constraint surface'},
  {name: 'advisoryLocks', support: 'partial', note: 'GET_LOCK named-lock substitute'},
  {name: 'enumDomainType', support: 'unsupported', note: 'no enum domain type in the closed vocabulary'},
  {name: 'fullTextSearch', support: 'partial', note: 'fulltext index; parser and stopword semantics are engine-specific'},
];
const error = detail => ({error:{kind:'mapping',detail}});

function request(command, operation, input, success = true) {
  const protocol = 'lekalo/runtime/v1', request_id = 'sha256:' + 'b'.repeat(64);
  const invocation = spawnSync(command[0], command.slice(1), {
    input:JSON.stringify({protocol,request_id,operation,input}), encoding:'utf8', timeout:10_000,
  });
  if (!success) {
    assert.notEqual(invocation.status,0);
    assert.equal(invocation.stdout,'');
    return;
  }
  assert.equal(invocation.status,0,invocation.stderr);
  const reply = JSON.parse(invocation.stdout);
  assert.equal(reply.protocol,protocol);
  assert.equal(reply.request_id,request_id);
  return reply.result;
}

for (const [label, command] of [['git package',[process.execPath,packageEntry]], ['Go executable',binary && [binary]]]) {
  test(label + ' advertises supported operations and qualifies all four catalogs', {skip:!command}, () => {
    const call = (dialect,operation,input) => request(command,'sql.dispatch',{dialect,operation,input});
    const description = request(command,'describe',{});
    assert.deepEqual(Object.keys(description).sort(), ['capabilities','id','operations','rules_api','version']);
    assert.equal(description.version,manifest.version);
    assert.equal(description.id, label === 'Go executable' && basename(binary).startsWith('lekalo-postgres') ? 'lekalo-postgres' : manifest.id);
    assert.ok(description.operations.includes('sql.dispatch'));
    assert.ok(description.operations.includes(compare));
    assert.ok(description.operations.includes('storage.render-statements'));
    assert.ok(description.operations.includes('storage.normalize-default'));
    assert.ok(description.operations.includes('storage.batch'));
    assert.ok(description.operations.includes(introspect));
    assert.ok(description.operations.includes(divergences));
    const pairs = [];
    for (const dialect of ['mysql','mariadb','sqlite','postgres']) {
      const rows = fixture[dialect === 'mariadb' ? 'mysql' : dialect];
      pairs.push('sql/v1/' + dialect + '/' + compare);
      const input = {types:rows.map(([declared,observed]) => ({declared,observed}))};
      const value = {equal:rows.map(r => r[2])};
      assert.deepEqual(call(dialect, compare, input), {value}, dialect);
      assert.deepEqual(call(dialect, compare, {types:[]}), {value:{equal:[]}});
      if (dialect === 'mysql' || dialect === 'mariadb') {
        assert.deepEqual(request(command, compare, {engine:dialect,...input}), value);
        pairs.push('sql/v1/' + dialect + '/' + introspect);
        pairs.push('sql/v1/' + dialect + '/' + divergences);
        assert.deepEqual(call(dialect, divergences, {}), {value:{divergences:expectedDivergences}});
      } else {
        assert.deepEqual(call(dialect, introspect, {engine:dialect, version:'1.0.0', sqlMode:[], tableEngines:[]}), error('operation-unsupported'));
      }
      if (dialect === 'postgres') {
        pairs.push('sql/v1/postgres/' + divergences);
        assert.deepEqual(call(dialect, divergences, {}), {value:{divergences:expectedDivergences}});
      } else {
        for (const op of postgresOnly) assert.deepEqual(call(dialect,op,{}), error('operation-unsupported'));
      }
      if (dialect === 'sqlite') {
        assert.deepEqual(call(dialect, divergences, {}), error('operation-unsupported'));
      }
    }
    for (const op of postgresOnly) pairs.push('sql/v1/postgres/' + op);
    assert.deepEqual(description.capabilities.filter(c => c.startsWith('sql/')).sort(), pairs.sort());
    assert.deepEqual(call('unknown',compare,{types:[]}),error('operation-unsupported'));
    assert.deepEqual(call('postgres','unavailable',{}),error('operation-unsupported'));

    // Dialect introspection checks matching storage_introspection/check.rs 100%.
    assert.deepEqual(
      call('mysql', introspect, {engine:'mysql', version:'8.0.36', sqlMode:requiredSqlMode, tableEngines:['innodb','innodb']}),
      {value:{engineMismatch:false, sqlModeMismatch:false, versionMismatch:false, tableEngineMismatches:[false,false]}},
    );
    assert.deepEqual(
      call('mysql', introspect, {engine:'mysql', version:'8.0.0', sqlMode:['ANSI_QUOTES',...requiredSqlMode,'ONLY_FULL_GROUP_BY'], tableEngines:[]}),
      {value:{engineMismatch:false, sqlModeMismatch:false, versionMismatch:false, tableEngineMismatches:[]}},
    );
    assert.deepEqual(
      call('mysql', introspect, {engine:'mariadb', version:'8.4.0', sqlMode:requiredSqlMode.slice(0,4), tableEngines:['innodb','myisam','InnoDB']}),
      {value:{engineMismatch:true, sqlModeMismatch:true, versionMismatch:true, tableEngineMismatches:[false,true,true]}},
    );
    assert.deepEqual(
      call('mysql', introspect, {engine:'mysql', version:'8.x.1', sqlMode:requiredSqlMode, tableEngines:[]}),
      {value:{engineMismatch:false, sqlModeMismatch:false, versionMismatch:true, tableEngineMismatches:[]}},
    );
    assert.deepEqual(
      call('mysql', introspect, {engine:'mysql', version:'8', sqlMode:requiredSqlMode, tableEngines:[]}),
      {value:{engineMismatch:false, sqlModeMismatch:false, versionMismatch:true, tableEngineMismatches:[]}},
    );
    assert.deepEqual(
      call('mariadb', introspect, {engine:'mariadb', version:'10.3.0', sqlMode:requiredSqlMode, tableEngines:['innodb']}),
      {value:{engineMismatch:false, sqlModeMismatch:false, versionMismatch:false, tableEngineMismatches:[false]}},
    );
    assert.deepEqual(
      call('mariadb', introspect, {engine:'mariadb', version:'10.11.6', sqlMode:requiredSqlMode, tableEngines:['innodb']}),
      {value:{engineMismatch:false, sqlModeMismatch:false, versionMismatch:false, tableEngineMismatches:[false]}},
    );
    assert.deepEqual(
      call('mariadb', introspect, {engine:'mariadb', version:'11.4.2', sqlMode:requiredSqlMode, tableEngines:['innodb']}),
      {value:{engineMismatch:false, sqlModeMismatch:false, versionMismatch:false, tableEngineMismatches:[false]}},
    );
    assert.deepEqual(
      call('mariadb', introspect, {engine:'mariadb', version:'10.2.44', sqlMode:requiredSqlMode, tableEngines:['innodb']}),
      {value:{engineMismatch:false, sqlModeMismatch:false, versionMismatch:true, tableEngineMismatches:[false]}},
    );
    assert.deepEqual(
      call('mariadb', introspect, {engine:'mariadb', version:'12.0.0', sqlMode:requiredSqlMode, tableEngines:['innodb']}),
      {value:{engineMismatch:false, sqlModeMismatch:false, versionMismatch:true, tableEngineMismatches:[false]}},
    );
    assert.deepEqual(
      call('mysql', introspect, {engine:'mysql', version:'8.0.36', sqlMode:[null], tableEngines:[]}),
      error('input-invalid'),
    );
    assert.deepEqual(
      call('mysql', introspect, {engine:'mysql', version:'8.0.36', sqlMode:[], tableEngines:[], extra:true}),
      error('input-invalid'),
    );
    assert.deepEqual(
      call('postgres', divergences, {source:'postgres', target:'mysql'}),
      {value:{divergences:expectedDivergences}},
    );
    assert.deepEqual(
      call('postgres', divergences, {source:'mysql', target:'postgres'}),
      error('divergence-pair-unsupported'),
    );
    assert.deepEqual(
      call('postgres', 'storage.batch', {
        requests: [
          {operation:'storage.type', input:{type:{name:'integer'}, policies:{json:'jsonb', enum:'check', array:'native'}}},
          {operation:'storage.sequence', input:{table:'task', column:'id'}},
          {operation:'storage.type', input:{type:{name:'array', element:{name:'text'}}, policies:{json:'jsonb', enum:'check', array:'unsupported'}}},
        ],
      }),
      {value:{results:[
        {value:'bigint'},
        {value:"nextval('seq_task_id')"},
        {error:{kind:'render', detail:'array-unsupported'}},
      ]}},
    );
    assert.deepEqual(
      call('postgres', 'storage.batch', {requests:[{operation:'storage.batch', input:{requests:[]}}]}),
      error('input-invalid'),
    );

    const pair = t => ({types:[{declared:t,observed:t}]});
    assert.deepEqual(call('postgres',compare,pair('🌲'.repeat(256))), {value:{equal:[true]}});
    assert.deepEqual(call('postgres',compare,pair('🌲'.repeat(257))), error('type-invalid'));
    assert.deepEqual(call('postgres',compare,pair('\ud800')),error('type-invalid'));
    assert.deepEqual(call('postgres',compare,pair('\ufffd')), {value:{equal:[true]}});
    assert.deepEqual(call('sqlite',compare,{...pair('ANY'),strict:true}), error('input-invalid'));
    assert.deepEqual(call('sqlite',compare,{types:[{observed:''}]}),error('type-invalid'));
    request(command,compare,{engine:'mysql',...pair('🌲'.repeat(17))},false);
  });
}

test('standalone compatibility entry files retain their direct calls', t => {
  const root = mkdtempSync(join(tmpdir(),'lekalo-sql-entry-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  for (const [name,extension] of [['lekalo-sql','mjs'],['lekalo-postgres','mjs'],['lekalo-mysql','cjs']]) {
    const entry = join(root, name+'.'+extension);
    copyFileSync(new URL('../bin/'+name+'.'+extension,import.meta.url),entry);
    const command = [process.execPath, entry];
    assert.equal(request(command,'describe',{}).id,name);
    if (name === 'lekalo-mysql') {
      assert.deepEqual(request(command,compare,{engine:'mysql',types:[]}), {equal:[]});
      request(command,'unknown',{},false);
    } else {
      assert.deepEqual(request(command,'storage.sequence',{table:'t',column:'id'}), {value:"nextval('seq_t_id')"});
    }
  }
  if (binary) {
    const legacy = join(root, 'lekalo-postgres' + (process.platform === 'win32' ? '.exe' : ''));
    copyFileSync(binary,legacy);
    chmodSync(legacy,0o755);
    assert.equal(request([legacy],'describe',{}).id,'lekalo-postgres');
    assert.deepEqual(request([legacy],'storage.sequence',{table:'t',column:'id'}),{value:"nextval('seq_t_id')"});
  }
});
