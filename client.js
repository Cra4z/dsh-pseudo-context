/**
 * Pseudo-context settings page, browser half.
 *
 * ## Where this page lives
 *
 * Its own row in the Settings sidebar, beside 通用设置 / 模型 / 内置插件 /
 * Agent 预设 / 插件市场.
 *
 * An earlier version registered into `settings.plugins.tab`, the list slot the
 * built-in Plugins section renders, and a comment here claimed that was "the
 * only seat a third-party package can claim". That was wrong: `settings.section`
 * is a public slot that any package can register into, and `dsh-market` uses it
 * for exactly this. The tab seat made the page reachable only as a sub-tab of
 * another plugin's section, which is not where a user looks for it.
 *
 * ## The icon
 *
 * `settings.section` has no `icon` field — the slot projects only `id`, `order`
 * and `label`. `dsh-market` works around that with a MutationObserver that
 * injects an SVG mask into its own nav row. This page does not: the row renders
 * with the label alone. A MutationObserver reaching into the shell's DOM is a
 * second thing that can break on a DSH update, and the label is legible without
 * a glyph. The slot's own signature is the contract; the missing icon is the
 * host's gap to close.
 *
 * ## Why plain fetch instead of ctx.configForms
 *
 * DSH's own settings forms only expose fields declared `.volatile()`. Every
 * field on this page is read once at activation and baked into the store, the
 * chunker and the embedding client, so none qualify. The Host half registers
 * `/pseudo-context/config` and this module talks to it with `fetch`; the write
 * still goes through the Host's `configEditor`, so there is one persistence
 * path, not two.
 *
 * ## The secret
 *
 * The API key never comes back over the wire. `GET` reports `{ set: true }`
 * and the input renders empty with a placeholder saying a key is stored. A
 * blank field on save means "leave it alone", not "clear it" — clearing is its
 * own explicit action, because a user who saves an unrelated field should not
 * silently lose their key.
 *
 * ## Why no build step
 *
 * This is a zero-dependency directory install that must stay testable with
 * plain `node`, so the module is hand-written to the loader's contract rather
 * than compiled: `window.__ModuleLoader__.load({ id, factory })`, React from
 * the browser module table, `h` instead of JSX.
 */

window.__ModuleLoader__.load({
  // Must match the package name: the loader keys modules by id, and a mismatch
  // between this and `package.json` leaves the settings page unmounted with no
  // error anywhere. The local install uses the `@local/` scope, so this line is
  // the one deliberate difference between the two builds.
  id: 'dsh-pseudo-context',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Route the Host half registers. */
    const ENDPOINT = '/pseudo-context/config'

    /** Dictionary namespace owned by this plugin. */
    const NS = 'pseudoContext.settings'

    const zh = {
      title: '伪上下文归档',
      intro: '把每个 turn 原文存档，需要时按需召回。这里只配置语义检索用的嵌入模型；留空则只用词法检索。',
      semanticOn: '语义检索：已启用',
      semanticOff: '语义检索：未启用（只有词法检索）',
      baseUrl: '接口地址',
      baseUrlHint: 'OpenAI 兼容的 /embeddings 端点，例如 https://api.openai.com/v1',
      apiKey: 'API 密钥',
      apiKeyStored: '已保存（留空则保持不变）',
      apiKeyEmpty: '未设置',
      model: '模型',
      modelHint: '例如 text-embedding-3-small',
      dim: '向量维度',
      dimHint: '留 0 则由接口返回决定',
      level: '召回力度',
      levelHint: '和推理等级一样，按任务需要调。它只改变告诉模型什么，不改变归档本身存了什么。',
      levelAuto: 'auto（跟随推理档位）',
      levelAutoHint: '你在模型选择器里设的推理档位，自动决定召回力度。不手动调就用这个。',
      levelOff: 'off',
      levelOffHint: '不设上下限。工具照给，查不查由模型自己判断。',
      levelLow: 'low',
      levelLowHint: '每 10 轮最多 1 次。归档当安全网，其余凭当前上下文作答。',
      levelMedium: 'medium',
      levelMediumHint: '每 10 轮最多 2 次。偶尔查个具体值，但不重读历史。',
      levelHigh: 'high',
      levelHighHint: '每 10 轮最多 3 次。够查清要紧的事，又不至于每句都去翻。',
      levelMax: 'max',
      levelMaxHint: '每轮最多 1 次。调试、审计、长对话用，准确比速度重要。',
      save: '保存',
      saving: '保存中…',
      saved: '已保存',
      reset: '撤销改动',
      test: '测试连接',
      testing: '测试中…',
      testOk: '连接正常，返回 {dim} 维向量',
      testFail: '连接失败：{message}',
      notWritable: '当前 profile 无法保存配置，请改 cordis.patch.yml 后重启 DSH。',
      loadFail: '读取配置失败：{message}',
      saveFail: '保存失败：{message}',
      loading: '读取中…',
      diagTitle: '诊断',
      diagIntro: '这个插件失败时是静默的——端点挂了也照样回答。下面的检查告诉你它到底有没有在工作。',
      diagRerun: '重新检查',
      diagChecking: '检查中…',
      diagNotRunning: '插件没有加载：这个设置页本身来自插件，能打开说明它至少加载了。如果这里报错，看 DSH 的插件列表。',
      diagOk: '正常',
      diagWarn: '注意',
      diagFail: '故障',
      diagOff: '未启用',
    }

    const en = {
      title: 'Pseudo-context archive',
      intro: 'Archives every turn verbatim and recalls it on demand. Only the embedding model for semantic recall is configured here; leave it empty to use lexical search alone.',
      semanticOn: 'Semantic recall: enabled',
      semanticOff: 'Semantic recall: off (lexical only)',
      baseUrl: 'Endpoint',
      baseUrlHint: 'An OpenAI-compatible /embeddings endpoint, e.g. https://api.openai.com/v1',
      apiKey: 'API key',
      apiKeyStored: 'Stored (leave blank to keep)',
      apiKeyEmpty: 'Not set',
      model: 'Model',
      modelHint: 'e.g. text-embedding-3-small',
      dim: 'Dimensions',
      dimHint: 'Leave 0 to use whatever the endpoint returns',
      level: 'Recall effort',
      levelHint: 'auto follows your reasoning effort. Or pin the ceiling by hand.',
      levelAuto: 'auto (follow reasoning effort)',
      levelAutoHint: 'The effort you already picked in the model picker decides how hard recall works. Leave it here unless you want to override.',
      levelOff: 'off',
      levelOffHint: 'No ceiling, no floor. The tools stay available; the model decides for itself.',
      levelLow: 'low',
      levelLowHint: 'At most 1 recall per 10 turns. The archive is a safety net.',
      levelMedium: 'medium',
      levelMediumHint: 'At most 2 recalls per 10 turns. Check the occasional specific without re-reading history.',
      levelHigh: 'high',
      levelHighHint: 'At most 3 recalls per 10 turns. Enough to check what matters.',
      levelMax: 'max',
      levelMaxHint: 'At most 1 recall per turn. For debugging, audits and long threads.',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved',
      reset: 'Discard changes',
      test: 'Test connection',
      testing: 'Testing…',
      testOk: 'Connected — {dim}-dimensional vector',
      testFail: 'Connection failed: {message}',
      notWritable: 'This profile cannot save configuration. Edit cordis.patch.yml and restart DSH.',
      loadFail: 'Could not read settings: {message}',
      saveFail: 'Could not save: {message}',
      loading: 'Loading…',
      diagTitle: 'Diagnostics',
      diagIntro: 'This plugin fails silently — a dead endpoint still answers. The checks below tell you whether it is actually working.',
      diagRerun: 'Re-check',
      diagChecking: 'Checking…',
      diagNotRunning: 'The plugin is not loaded: this page comes from the plugin, so being able to open it means it loaded. If this panel errors, check the DSH plugin list.',
      diagOk: 'OK',
      diagWarn: 'Attention',
      diagFail: 'Failed',
      diagOff: 'Off',
    }

    /** Substitute {name} placeholders. */
    function format(template, vars) {
      return template.replace(/\{(\w+)\}/g, (_, key) => (vars[key] === undefined ? '' : String(vars[key])))
    }

    /** Minimal inline styles: the host theme is inherited, nothing is overridden globally. */
    const styles = {
      wrap: { display: 'flex', flexDirection: 'column', gap: '14px', maxWidth: '640px' },
      intro: { margin: 0, opacity: 0.75, lineHeight: 1.5, fontSize: '13px' },
      status: { margin: 0, fontSize: '12px', opacity: 0.8 },
      row: { display: 'flex', flexDirection: 'column', gap: '4px' },
      label: { fontSize: '12px', fontWeight: 600, opacity: 0.9 },
      input: {
        padding: '6px 8px', fontSize: '13px', borderRadius: '6px',
        border: '1px solid rgba(128,128,128,0.35)', background: 'transparent',
        color: 'inherit', fontFamily: 'inherit', width: '100%', boxSizing: 'border-box',
      },
      hint: { fontSize: '11px', opacity: 0.6, lineHeight: 1.4 },
      actions: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
      button: {
        padding: '6px 12px', fontSize: '13px', borderRadius: '6px', cursor: 'pointer',
        border: '1px solid rgba(128,128,128,0.4)', background: 'rgba(128,128,128,0.12)',
        color: 'inherit', fontFamily: 'inherit',
      },
      primary: {
        padding: '6px 12px', fontSize: '13px', borderRadius: '6px', cursor: 'pointer',
        border: '1px solid transparent', background: '#247bbf', color: '#fff', fontFamily: 'inherit',
      },
      note: { fontSize: '12px', lineHeight: 1.5 },
      ok: { color: '#2e7d32' },
      bad: { color: '#c62828' },
      warn: { color: '#ed6c02' },
      off: { color: 'rgba(128,128,128,0.8)' },
      panel: {
        border: '1px solid rgba(128,128,128,0.25)', borderRadius: '8px',
        padding: '12px', display: 'flex', flexDirection: 'column', gap: '10px',
      },
      panelHead: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' },
      panelTitle: { fontSize: '13px', fontWeight: 600, margin: 0 },
      check: { display: 'flex', flexDirection: 'column', gap: '2px', fontSize: '12px' },
      checkRow: { display: 'flex', gap: '8px', alignItems: 'baseline' },
      badge: { fontSize: '11px', fontWeight: 600, minWidth: '52px' },
      checkDetail: { lineHeight: 1.45, opacity: 0.85 },
      checkHint: { lineHeight: 1.45, opacity: 0.6, paddingLeft: '60px' },
      choices: { display: 'flex', flexDirection: 'column', gap: '8px', width: '100%' },
      choice: {
        display: 'flex', gap: '8px', alignItems: 'flex-start', cursor: 'pointer',
        padding: '8px 10px', borderRadius: '6px',
        border: '1px solid rgba(128,128,128,0.25)',
      },
      choiceDisabled: { opacity: 0.5, cursor: 'default' },
      choiceBody: { display: 'flex', flexDirection: 'column', gap: '2px' },
      choiceLabel: { fontSize: '13px' },
      choiceHint: { fontSize: '12px', lineHeight: 1.45, opacity: 0.65 },
    }

    /** A labelled text input. */
    function Field({ label, hint, value, onChange, placeholder, type, disabled }) {
      return h('div', { style: styles.row },
        h('label', { style: styles.label }, label),
        h('input', {
          style: styles.input,
          type: type ?? 'text',
          value,
          placeholder,
          disabled,
          onChange: (event) => { onChange(event.target.value) },
        }),
        hint ? h('span', { style: styles.hint }, hint) : null)
    }

    /**
     * A labelled set of mutually exclusive options.
     *
     * Radio buttons rather than a select: there are three choices and each one
     * needs a sentence of explanation. A dropdown hides the alternatives and
     * their explanations behind a click, which is exactly the information the
     * reader needs in order to choose.
     *
     * Each option carries its own hint because the difference between them is
     * not obvious from the labels — "always" vs "eager" is a distinction about
     * failure modes, not about frequency.
     */
    function Choice({ label, hint, value, options, onChange, disabled }) {
      return h('div', { style: styles.row },
        h('label', { style: styles.label }, label),
        h('div', { style: styles.choices },
          ...options.map((option) => h('label', {
            key: option.value,
            style: { ...styles.choice, ...(disabled ? styles.choiceDisabled : {}) },
          },
          h('input', {
            type: 'radio',
            name: label,
            checked: value === option.value,
            disabled,
            onChange: () => { onChange(option.value) },
          }),
          h('span', { style: styles.choiceBody },
            h('span', { style: styles.choiceLabel }, option.label),
            h('span', { style: styles.choiceHint }, option.hint))))),
        hint ? h('span', { style: styles.hint }, hint) : null)
    }

    /** State to colour and label. */
    const STATE_STYLE = { ok: 'ok', warn: 'warn', fail: 'bad', off: 'off' }
    const STATE_KEY = { ok: 'diagOk', warn: 'diagWarn', fail: 'diagFail', off: 'diagOff' }

    /**
     * The diagnostics panel.
     *
     * One row per subsystem rather than a single status light: the whole point
     * is to say *which* part broke. A failing check always carries a hint, so
     * the reader is never left with "it is broken" and no next step.
     */
    function Diagnostics({ t, checks, busy, onRerun }) {
      return h('div', { style: styles.panel },
        h('div', { style: styles.panelHead },
          h('p', { style: styles.panelTitle }, t('diagTitle')),
          h('button', {
            type: 'button', style: styles.button,
            disabled: busy,
            onClick: () => { onRerun() },
          }, busy ? t('diagChecking') : t('diagRerun'))),
        h('p', { style: styles.hint }, t('diagIntro')),
        ...checks.map((check) => h('div', { key: check.id, style: styles.check },
          h('div', { style: styles.checkRow },
            h('span', { style: { ...styles.badge, ...(styles[STATE_STYLE[check.state]] ?? {}) } }, t(STATE_KEY[check.state] ?? 'diagWarn')),
            h('span', { style: styles.checkDetail }, check.detail)),
          check.hint === undefined ? null
            : h('span', { style: styles.checkHint }, check.hint))))
    }

    /** The settings page. */
    function SettingsPage({ t }) {
      const [loading, setLoading] = React.useState(true)
      const [loadError, setLoadError] = React.useState()
      const [writable, setWritable] = React.useState(false)
      const [semantic, setSemantic] = React.useState(false)
      const [keySet, setKeySet] = React.useState(false)
      const [values, setValues] = React.useState({ embeddingBaseUrl: '', embeddingApiKey: '', embeddingModel: '', embeddingDim: 0, recallLevel: 'auto' })
      const [dirty, setDirty] = React.useState(false)
      const [busy, setBusy] = React.useState()
      const [message, setMessage] = React.useState()
      const [checks, setChecks] = React.useState([])
      const [checking, setChecking] = React.useState(false)

      /** Load the current configuration. */
      const load = React.useCallback(async () => {
        setLoading(true)
        setLoadError(undefined)
        try {
          const res = await fetch(ENDPOINT, { headers: { accept: 'application/json' } })
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const body = await res.json()
          setWritable(body.writable === true)
          setSemantic(body.semantic === true)
          setKeySet(body.values?.embeddingApiKey?.set === true)
          setValues({
            embeddingBaseUrl: String(body.values?.embeddingBaseUrl ?? ''),
            // Never the value: the field starts empty and a blank save keeps it.
            embeddingApiKey: '',
            embeddingModel: String(body.values?.embeddingModel ?? ''),
            embeddingDim: Number(body.values?.embeddingDim ?? 0),
            recallLevel: String(body.values?.recallLevel ?? 'auto'),
          })
          setChecks(Array.isArray(body.diagnostics) ? body.diagnostics : [])
          setDirty(false)
        } catch (error) {
          setLoadError(error instanceof Error ? error.message : String(error))
        } finally {
          setLoading(false)
        }
      }, [])

      React.useEffect(() => { void load() }, [load])

      /**
       * Re-run the checks, this time asking the Host to probe the endpoint.
       *
       * The initial load deliberately does not probe: opening a settings page
       * should not make a network call to a third party. Pressing this button
       * is the user saying they want one.
       */
      const recheck = async () => {
        setChecking(true)
        try {
          const res = await fetch(`${ENDPOINT}?probe=1`, { headers: { accept: 'application/json' } })
          const body = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`)
          setChecks(Array.isArray(body.diagnostics) ? body.diagnostics : [])
          setSemantic(body.semantic === true)
        } catch (error) {
          setChecks([{
            id: 'fetch',
            state: 'fail',
            detail: error instanceof Error ? error.message : String(error),
            hint: t('diagNotRunning'),
          }])
        } finally {
          setChecking(false)
        }
      }

      /** Update one field. */
      const update = (name, value) => {
        setValues((previous) => ({ ...previous, [name]: value }))
        setDirty(true)
        setMessage(undefined)
      }

      /** Save every changed field. A blank key is omitted, never cleared. */
      const save = async () => {
        setBusy('save')
        setMessage(undefined)
        try {
          const payload = {
            embeddingBaseUrl: values.embeddingBaseUrl,
            embeddingModel: values.embeddingModel,
            embeddingDim: Number(values.embeddingDim) || 0,
            recallLevel: values.recallLevel,
          }
          if (values.embeddingApiKey !== '') payload.embeddingApiKey = values.embeddingApiKey

          const res = await fetch(ENDPOINT, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })
          const body = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`)

          setSemantic(body.semantic === true)
          if (payload.embeddingApiKey !== undefined) setKeySet(true)
          setValues((previous) => ({ ...previous, embeddingApiKey: '' }))
          setDirty(false)
          setMessage({ kind: 'ok', text: t('saved') })
        } catch (error) {
          setMessage({ kind: 'bad', text: format(t('saveFail'), { message: error instanceof Error ? error.message : String(error) }) })
        } finally {
          setBusy(undefined)
        }
      }

      /**
       * Probe the endpoint.
       *
       * Saving is not required first: the probe posts the form's current values,
       * so a user can find out whether an endpoint works before committing it.
       * It goes through the same route, which is why it reports the Host's own
       * error text rather than a guess.
       */
      const test = async () => {
        setBusy('test')
        setMessage(undefined)
        try {
          const res = await fetch(`${ENDPOINT}?probe=1`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              embeddingBaseUrl: values.embeddingBaseUrl,
              embeddingModel: values.embeddingModel,
              embeddingDim: Number(values.embeddingDim) || 0,
              ...values.embeddingApiKey === '' ? {} : { embeddingApiKey: values.embeddingApiKey },
              __probe: true,
            }),
          })
          const body = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`)
          setMessage({ kind: 'ok', text: format(t('testOk'), { dim: body.dim ?? '?' }) })
        } catch (error) {
          setMessage({ kind: 'bad', text: format(t('testFail'), { message: error instanceof Error ? error.message : String(error) }) })
        } finally {
          setBusy(undefined)
        }
      }

      if (loading) return h('p', { style: styles.status }, t('loading'))
      if (loadError !== undefined) {
        return h('p', { style: { ...styles.note, ...styles.bad } }, format(t('loadFail'), { message: loadError }))
      }

      return h('div', { style: styles.wrap },
        h('p', { style: styles.intro }, t('intro')),
        h('p', { style: { ...styles.status, ...(semantic ? styles.ok : {}) } }, semantic ? t('semanticOn') : t('semanticOff')),

        h(Diagnostics, { t, checks, busy: checking, onRerun: () => { void recheck() } }),

        writable ? null : h('p', { style: { ...styles.note, ...styles.bad } }, t('notWritable')),

        h(Field, {
          label: t('baseUrl'), hint: t('baseUrlHint'),
          value: values.embeddingBaseUrl,
          placeholder: 'https://api.openai.com/v1',
          disabled: !writable,
          onChange: (v) => { update('embeddingBaseUrl', v) },
        }),
        h(Field, {
          label: t('apiKey'),
          hint: keySet ? t('apiKeyStored') : t('apiKeyEmpty'),
          value: values.embeddingApiKey,
          placeholder: keySet ? '••••••••' : '',
          type: 'password',
          disabled: !writable,
          onChange: (v) => { update('embeddingApiKey', v) },
        }),
        h(Field, {
          label: t('model'), hint: t('modelHint'),
          value: values.embeddingModel,
          placeholder: 'text-embedding-3-small',
          disabled: !writable,
          onChange: (v) => { update('embeddingModel', v) },
        }),
        h(Field, {
          label: t('dim'), hint: t('dimHint'),
          value: String(values.embeddingDim),
          type: 'number',
          disabled: !writable,
          onChange: (v) => { update('embeddingDim', v) },
        }),

        // Placed after the embedding fields because it is a policy choice about
        // how recall behaves, not a connection setting. Reading the embedding
        // block first gives the reader the context for what "recall" means here.
        h(Choice, {
          label: t('level'),
          hint: t('levelHint'),
          value: values.recallLevel,
          disabled: !writable,
          options: [
            { value: 'auto', label: t('levelAuto'), hint: t('levelAutoHint') },
            { value: 'off', label: t('levelOff'), hint: t('levelOffHint') },
            { value: 'low', label: t('levelLow'), hint: t('levelLowHint') },
            { value: 'medium', label: t('levelMedium'), hint: t('levelMediumHint') },
            { value: 'high', label: t('levelHigh'), hint: t('levelHighHint') },
            { value: 'max', label: t('levelMax'), hint: t('levelMaxHint') },
          ],
          onChange: (v) => { update('recallLevel', v) },
        }),

        h('div', { style: styles.actions },
          h('button', {
            type: 'button', style: styles.primary,
            disabled: !writable || busy !== undefined || !dirty,
            onClick: () => { void save() },
          }, busy === 'save' ? t('saving') : t('save')),
          h('button', {
            type: 'button', style: styles.button,
            disabled: !writable || busy !== undefined,
            onClick: () => { void test() },
          }, busy === 'test' ? t('testing') : t('test')),
          h('button', {
            type: 'button', style: styles.button,
            disabled: busy !== undefined || !dirty,
            onClick: () => { void load() },
          }, t('reset'))),

        message === undefined ? null
          : h('p', { style: { ...styles.note, ...(message.kind === 'ok' ? styles.ok : styles.bad) } }, message.text))
    }

    return {
      inject: ['slots', 'locale'],

      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'pseudo-context: settings dictionary')

        // Its own row in the Settings sidebar.
        //
        // `order: 20` places it after 内置插件 (15) and before 插件市场 (40),
        // which is the same neighbourhood as the other built-in sections rather
        // than at the far end past third-party entries.
        //
        // No `children`: this page has no tabs of its own. The slot passes
        // `{ t, renderSlot, useTabs }` to the component; only `t` is used here,
        // and the component ignores the rest, so a future tab list can be added
        // without changing the page.
        ctx.effect(() => ctx.slots.register({
          name: 'settings.section',
          id: 'pseudo-context',
          order: 20,
          label: () => t('title'),
          locale: NS,
          inject: () => ({ t }),
        }, SettingsPage), 'pseudo-context: settings section')
      },
    }
  },
})
