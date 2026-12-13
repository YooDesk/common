import { postSession } from './session.js';

// 清理失败不能覆盖连接首错；同时保留两者并停止后续选路。
export async function disposeAfterFailure(prepared, error, options) {
  try {
    await prepared.dispose?.(options);
  } catch (cleanupError) {
    throw new AggregateError(
      [error, cleanupError],
      `${error.message}; cleanup failed: ${cleanupError.message}`,
      { cause: error },
    );
  }
}

// 释放原代次；用户明确撤销整个SID应使用DELETE，不能用旧连接dispose代替该意图。
export function releaseSession(options) {
  return postSession('release', options);
}
