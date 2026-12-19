// 先生のプランと、プランごとの生徒の上限（計画書 D4）。
//
// - 数えるのはアーカイブしていない生徒。上限に達したら、生徒の追加（とアーカイブの取り消し）だけを断る。
// - 上限を超えても、すでにいる生徒の練習は止めない。支払いが切れた先生の生徒が、ある日突然練習
//   できなくなる事態を作らない。
// - 金額はコードに書かない（Stripe の Price ID を環境変数で渡す。WP-7）。ここにあるのは上限だけ。

const PLANS = ["free", "beta", "studio"];

const STUDENT_LIMITS = {
  free: 3,
  beta: 30,
  studio: 30
};

function isPlan(value) {
  return PLANS.includes(value);
}

function studentLimit(plan) {
  return STUDENT_LIMITS[plan] ?? STUDENT_LIMITS.free;
}

module.exports = {
  PLANS,
  STUDENT_LIMITS,
  isPlan,
  studentLimit
};
