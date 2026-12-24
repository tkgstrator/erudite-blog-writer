import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { normalizeSqlParams, type SqlParams } from '@/db/driver'
import { bindNamedSql, compileNamedSql } from '@/db/named-sql'

const compile = (sql: string) => {
  const compiled = compileNamedSql(sql)
  return { sql: compiled.sql, names: [...compiled.paramNames] }
}

describe('compileNamedSql scanner', () => {
  test('escaped single quotes keep the literal verbatim', () => {
    expect(compile("SELECT 'it''s :not a param' AS a, :p AS b")).toEqual({
      sql: "SELECT 'it''s :not a param' AS a, ? AS b",
      names: ['p']
    })
    expect(compile("SELECT '''' || :x")).toEqual({ sql: "SELECT '''' || ?", names: ['x'] })
  })

  test('double-quoted, backtick and bracket identifiers are copied verbatim', () => {
    const sql = 'SELECT "co:l" , `x:y`, [z:w], "a""b:c" FROM t WHERE a = :a'
    expect(compile(sql)).toEqual({ sql: sql.replace(':a', '?'), names: ['a'] })
  })

  test('line comments with and without a trailing newline', () => {
    expect(compile('SELECT :a -- :b ignored\n, :c')).toEqual({ sql: 'SELECT ? -- :b ignored\n, ?', names: ['a', 'c'] })
    expect(compile('SELECT :a -- trailing :b')).toEqual({ sql: 'SELECT ? -- trailing :b', names: ['a'] })
  })

  test('block comments are skipped; an unterminated one throws', () => {
    expect(compile('SELECT /* :x \n :y */ :z')).toEqual({ sql: 'SELECT /* :x \n :y */ ?', names: ['z'] })
    expect(() => compileNamedSql('SELECT :a /* never closed')).toThrow(SyntaxError)
    expect(() => compileNamedSql("SELECT 'open")).toThrow(SyntaxError)
    expect(() => compileNamedSql('SELECT [open')).toThrow(SyntaxError)
  })

  test('longest match wins for parameter names', () => {
    expect(compile('VALUES (:now, :nowMs, :st0, :st1)').names).toEqual(['now', 'nowMs', 'st0', 'st1'])
    expect(compile(':nowMs+:now').names).toEqual(['nowMs', 'now'])
  })

  test('repeated parameters produce one positional slot each', () => {
    const compiled = compileNamedSql('SELECT :a + :a AS twice, :b AS b, :a AS again')
    expect(compiled.sql).toBe('SELECT ? + ? AS twice, ? AS b, ? AS again')
    expect(compiled.paramNames).toEqual(['a', 'a', 'b', 'a'])
    expect(bindNamedSql(compiled, { a: 7, b: 'x' })).toEqual([7, 7, 'x', 7])
  })

  test('bare words containing $ and non-ASCII identifiers are not parameters', () => {
    expect(compile('SELECT a$b, 名前 FROM t WHERE c = :c')).toEqual({
      sql: 'SELECT a$b, 名前 FROM t WHERE c = ?',
      names: ['c']
    })
  })

  test.each([
    ['::', 'SELECT x::text'],
    ['@name', 'SELECT @name'],
    ['$name', 'SELECT $name'],
    ['?', 'SELECT ?'],
    ['?1', 'SELECT ?1'],
    ['bare :', 'SELECT : AS a'],
    ['digit start', 'SELECT :1abc'],
    ['non-ASCII suffix', 'SELECT :aé']
  ])('rejects %s', (_label, sql) => {
    expect(() => compileNamedSql(sql)).toThrow(SyntaxError)
  })

  test('cache hit returns the identical compiled object', () => {
    const sql = 'SELECT :cacheProbe AS v -- cache identity'
    expect(compileNamedSql(sql)).toBe(compileNamedSql(sql))
  })
})

describe('bindNamedSql', () => {
  test('missing (or only inherited) keys throw RangeError; extra keys are ignored', () => {
    const compiled = compileNamedSql('SELECT :a, :b')
    expect(() => bindNamedSql(compiled, { a: 1 })).toThrow(RangeError)
    const inherited: SqlParams = Object.create({ a: 1, b: 2 })
    expect(() => bindNamedSql(compiled, inherited)).toThrow(/Missing SQL parameter :a/)
    expect(bindNamedSql(compiled, { a: 1, b: 2, unused: 3 })).toEqual([1, 2])
    expect(() => bindNamedSql(compiled)).toThrow(RangeError)
  })

  test('normalizes booleans, undefined and safe bigints; rejects unsafe values', () => {
    const compiled = compileNamedSql('SELECT :t, :f, :u, :n, :big')
    expect(bindNamedSql(compiled, { t: true, f: false, u: undefined, n: null, big: 42n })).toEqual([
      1,
      0,
      null,
      null,
      42
    ])
    expect(() => bindNamedSql(compileNamedSql('SELECT :x'), { x: 2n ** 60n })).toThrow(RangeError)
    expect(() => bindNamedSql(compileNamedSql('SELECT :x'), { x: Number.NaN })).toThrow(TypeError)
  })
})

describe('positional vs native named binding parity (bun:sqlite)', () => {
  const dbs: Database[] = []
  afterEach(() => {
    for (const db of dbs.splice(0)) db.close()
  })

  const open = (): Database => {
    const db = new Database(':memory:', { strict: true })
    dbs.push(db)
    db.exec(`CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, score INTEGER, note TEXT)`)
    return db
  }

  const QUERIES: readonly string[] = [
    "SELECT id, name, ':fake' AS lit FROM items WHERE score >= :min AND name <> 'it''s :no' ORDER BY id",
    'SELECT COUNT(*) AS n, :min + :min AS twice FROM items WHERE score BETWEEN :min AND :max -- :ignored',
    'SELECT "name" AS [weird:alias], score FROM items /* :skip */ WHERE note IS :note OR score < :max ORDER BY id',
    'SELECT :now AS now, :nowMs AS nowMs, :st0 || :st1 AS joined',
    'UPDATE items SET score = score + :delta WHERE id = :id RETURNING id, score'
  ]

  /** Deterministic LCG (no ambient randomness in tests). */
  const rng = (seed: number) => {
    const state = { s: seed }
    return () => {
      state.s = (state.s * 1_103_515_245 + 12_345) % 2_147_483_648
      return state.s / 2_147_483_648
    }
  }

  test('compiled positional bindings return the same rows as native named bindings', () => {
    const [native, positional] = [open(), open()]
    const random = rng(20261223)
    const rows = Array.from({ length: 25 }, (_, i) => ({
      id: i + 1,
      name: `item-${i}${random() < 0.2 ? " o'brien :x" : ''}`,
      score: Math.floor(random() * 100),
      note: random() < 0.3 ? null : `note ${i}`
    }))
    const insert = 'INSERT INTO items (id, name, score, note) VALUES (:id, :name, :score, :note)'
    for (const row of rows) {
      native.query(insert).run(row)
      const compiled = compileNamedSql(insert)
      positional.prepare(compiled.sql).run(...bindNamedSql(compiled, row))
    }
    for (const iteration of Array.from({ length: 40 }, (_, i) => i)) {
      const min = Math.floor(random() * 60)
      const params: SqlParams = {
        min,
        max: min + Math.floor(random() * 50),
        note: random() < 0.5 ? null : `note ${iteration % 25}`,
        now: iteration,
        nowMs: iteration * 1000,
        st0: `a${iteration}`,
        st1: random() < 0.5 ? 'b' : "c'd",
        delta: random() < 0.5 ? true : 3,
        id: (iteration % 25) + 1
      }
      for (const sql of QUERIES) {
        const compiled = compileNamedSql(sql)
        const used = Object.fromEntries(compiled.paramNames.map((name) => [name, params[name]]))
        const expected = native.query(sql).all(normalizeSqlParams(used))
        const actual = positional.prepare(compiled.sql).all(...bindNamedSql(compiled, params))
        expect(actual).toEqual(expected)
      }
    }
    expect(positional.query('SELECT * FROM items ORDER BY id').all()).toEqual(
      native.query('SELECT * FROM items ORDER BY id').all()
    )
  })
})
