import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { loadWeb } from './load-web.mjs'

const { openStoreDatabase } = loadWeb('src/main/services/store-database.ts')
const { AiStore } = loadWeb('src/main/services/ai-store.ts')
const { startAiDraft, editAiDraft, aiChanged, aiChange } = loadWeb(
  'src/renderer/src/components/Settings/ai-settings.ts'
)

function temporaryHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'messh-web-settings-'))
  t.after(() => rmSync(home, { recursive: true }))
  return home
}

function withStore(home, run) {
  const db = openStoreDatabase(home)
  try {
    const store = new AiStore(db, {
      encrypt: () => assert.fail('联网设置不应改写密钥'),
      decrypt: () => assert.fail('联网设置不应读取密钥')
    })
    return run(store, db)
  } finally {
    db.close()
  }
}

test('新库默认禁止联网，开关和搜索网站可分别修改、保存和重新读取', (t) => {
  const home = temporaryHome(t)
  const saved = withStore(home, (store) => {
    const initial = startAiDraft(store.config())
    assert.equal(initial.value.webEnabled, false)
    assert.equal(initial.value.webSearchEngine, 'bing')
    assert.equal(aiChanged(initial), false)
    const enabled = editAiDraft(initial, { webEnabled: true })
    assert.equal(aiChanged(enabled), true)
    const next = startAiDraft(store.save(aiChange(enabled)))
    const changed = editAiDraft(next, { webSearchEngine: 'duckduckgo' })
    assert.equal(aiChanged(changed), true)
    return store.save(aiChange(changed))
  })
  withStore(home, (store) => {
    assert.deepEqual(store.config(), saved)
    assert.equal(store.resolve().webEnabled, true)
    assert.equal(store.resolve().webSearchEngine, 'duckduckgo')
    const disabled = store.save({ ...saved, webEnabled: false })
    assert.equal(disabled.webEnabled, false)
    assert.equal(disabled.webSearchEngine, 'duckduckgo')
  })
  withStore(home, (store) => {
    const quick = store.saveQuick({ model: 'next', webEnabled: true })
    assert.equal(quick.webEnabled, false)
    assert.equal(quick.webSearchEngine, 'duckduckgo')
  })
})

test('旧 v3 配置默认不联网，保留密文、命令偏好和旧版保存请求未提供的字段', (t) => {
  const home = temporaryHome(t)
  const original = withStore(home, (store, db) => {
    store.save({ ...store.config(), baseUrl: 'https://model.example', readOnlyCommands: ['pwd'] })
    db.exec("UPDATE ai_config SET api_key=X'010203'; DROP TABLE ai_web_config")
    return db.prepare('SELECT * FROM ai_config').get()
  })
  withStore(home, (store, db) => {
    const old = store.config()
    assert.equal(old.webEnabled, false)
    assert.equal(old.webSearchEngine, 'bing')
    assert.equal(old.hasKey, true)
    assert.equal('apiKey' in old, false)
    const saved = store.save({ ...old, webEnabled: true, webSearchEngine: 'duckduckgo' })
    const legacy = aiChange(startAiDraft(saved))
    delete legacy.webEnabled
    delete legacy.webSearchEngine
    store.save(legacy)
    const quick = store.saveQuick({ webEnabled: false, webSearchEngine: 'bing' })
    assert.equal(quick.webEnabled, true)
    assert.equal(quick.webSearchEngine, 'duckduckgo')
    const current = db.prepare('SELECT * FROM ai_config').get()
    assert.deepEqual({ ...current }, { ...original, revision: original.revision + 2 })
  })
})

test('拒绝无效联网参数，写入联网设置失败时回滚整份配置', (t) => {
  withStore(temporaryHome(t), (store, db) => {
    const initial = store.config()
    for (const patch of [
      { webEnabled: 'false' },
      { webSearchEngine: null },
      { webSearchEngine: 'other' }
    ]) {
      assert.throws(() => store.save({ ...initial, ...patch }), /联网设置无效/)
    }
    db.exec(`CREATE TEMP TRIGGER fail_web BEFORE INSERT ON ai_web_config
      BEGIN SELECT RAISE(ABORT, 'test rollback'); END`)
    assert.throws(() => store.save({ ...initial, model: 'new', webEnabled: true }), /test rollback/)
    assert.deepEqual(store.config(), initial)
  })
})

for (const version of [1, 2]) {
  test(`从 v${version} 升级时保留原版本备份，联网偏好默认关闭`, (t) => {
    const home = temporaryHome(t)
    const db = new DatabaseSync(join(home, 'messh.sqlite3'))
    db.exec(`CREATE TABLE settings (id INTEGER PRIMARY KEY, remember_window_size INTEGER);
      INSERT INTO settings VALUES (1, 0);
      PRAGMA user_version = ${version}`)
    db.close()
    withStore(home, (store, db) => {
      assert.equal(store.config().webEnabled, false)
      const row = db.prepare('SELECT * FROM settings').get()
      assert.equal(row.remember_window_size, version === 1 ? 1 : 0)
    })
    const backups = readdirSync(home).filter((name) => name.endsWith('.bak'))
    assert.equal(backups.length, 1)
    const backup = new DatabaseSync(join(home, backups[0]), { readOnly: true })
    try {
      assert.equal(backup.prepare('PRAGMA user_version').get().user_version, version)
      assert.equal(backup.prepare('SELECT * FROM settings').get().remember_window_size, 0)
      assert.equal(backup.prepare('PRAGMA quick_check').get().quick_check, 'ok')
    } finally {
      backup.close()
    }
  })
}
