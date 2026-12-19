// 試行回数の制限（計画書 D3）。プロセス内のメモリに持つ（本番は 1 プロセス）。
//
// どちらの制限も、試行を**始める前に 1 回ぶん数える**。照合（scrypt）は数十 ms の非同期処理なので、
// 結果が出てから数えると、同時に送られた何十件もの試行が、どれも「まだ数えていない」状態で判定を
// すり抜ける。成功したら数えた分を戻す（take → refund / succeed）。
//
// 鍵の数には上限を付ける。IP やメールアドレスを変えながら送られても、メモリを使い切らない。

const DEFAULT_MAX_KEYS = 10_000;

function trimMap(map, maxKeys, isExpired) {
  if (map.size <= maxKeys) return;
  for (const [key, entry] of map) {
    if (isExpired(entry)) map.delete(key);
  }
  // それでも多ければ、古く入れたものから捨てる（Map は入れた順に回る）。
  while (map.size > maxKeys) {
    map.delete(map.keys().next().value);
  }
}

// 固定の時間枠の中で limit 回まで。IP ごとの制限に使う。
function createWindowLimiter({ limit, windowMs, maxKeys = DEFAULT_MAX_KEYS, now = Date.now }) {
  const entries = new Map();

  function current(key) {
    const entry = entries.get(key);
    if (!entry) return null;
    if (entry.resetAt <= now()) {
      entries.delete(key);
      return null;
    }
    return entry;
  }

  return {
    take(key) {
      const entry = current(key);
      if (entry && entry.count >= limit) {
        return { ok: false, retryAfterMs: entry.resetAt - now() };
      }
      if (entry) {
        entry.count += 1;
      } else {
        entries.set(key, { count: 1, resetAt: now() + windowMs });
        const t = now();
        trimMap(entries, maxKeys, (item) => item.resetAt <= t);
      }
      return { ok: true };
    },
    refund(key) {
      const entry = current(key);
      if (entry && entry.count > 0) entry.count -= 1;
    },
    size() {
      return entries.size;
    }
  };
}

// 失敗が続くほど待ち時間を延ばす。メールアドレスごとのログインに使う。
// freeFailures 回目の失敗から、baseMs、その倍、… と延ばし、maxMs で止める。成功すると忘れる。
// 鍵はメールアドレスの文字列そのもので、登録済みかどうかに依らない（待たされ方で登録の有無が分からない）。
function createBackoff({ freeFailures, baseMs, maxMs, forgetMs = 24 * 60 * 60 * 1000, maxKeys = DEFAULT_MAX_KEYS, now = Date.now }) {
  const entries = new Map();

  return {
    take(key) {
      const t = now();
      let entry = entries.get(key);
      if (entry && t - entry.lastAt > forgetMs) {
        entries.delete(key);
        entry = undefined;
      }
      if (entry && entry.lockedUntil > t) {
        return { ok: false, retryAfterMs: entry.lockedUntil - t };
      }
      if (!entry) {
        entry = { failures: 0, lockedUntil: 0, lastAt: t };
        entries.set(key, entry);
        trimMap(entries, maxKeys, (item) => item.lockedUntil <= t && t - item.lastAt > forgetMs);
      }
      entry.failures += 1;
      entry.lastAt = t;
      if (entry.failures >= freeFailures) {
        entry.lockedUntil = t + Math.min(baseMs * 2 ** (entry.failures - freeFailures), maxMs);
      }
      return { ok: true };
    },
    succeed(key) {
      entries.delete(key);
    },
    size() {
      return entries.size;
    }
  };
}

module.exports = {
  createWindowLimiter,
  createBackoff
};
