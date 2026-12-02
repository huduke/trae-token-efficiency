'use strict';

function createContributionStore({ client, getEmail, getSource = () => 'local', onChange = () => {}, now = Date.now }) {
  let state = { kind: 'idle' }, generation = 0, disposed = false, flight = null, lastKey = '';
  function invalidate() { generation++; lastKey = ''; flight = null; state = { kind: 'idle' }; }
  function refresh(range, { force = false } = {}) {
    if (disposed) return Promise.resolve();
    const email = getEmail();
    const source = getSource();
    const key = JSON.stringify([range.start, range.end, email, source]);
    if (key === lastKey && flight) return flight;
    if (!force && key === lastKey && now() - state.checkedAt < 30 * 1000) return Promise.resolve();
    const current = ++generation;
    lastKey = key;
    state = { kind: 'loading', range, source };
    onChange();
    const promise = Promise.resolve().then(() => client.query(range, email)).then(result => {
      if (disposed || current !== generation) return;
      state = { kind: 'ready', range, source, ...result, checkedAt: now() };
    }, error => {
      if (disposed || current !== generation) return;
      state = { kind: 'error', range, source,
        message: error instanceof Error ? error.message : 'AI 贡献率查询失败，请刷新重试', checkedAt: now() };
    }).finally(() => {
      if (!disposed && current === generation) { flight = null; onChange(); }
    });
    flight = promise;
    return promise;
  }
  return { get state() { return state; }, refresh, invalidate, dispose() { disposed = true; invalidate(); } };
}

module.exports = { createContributionStore };
