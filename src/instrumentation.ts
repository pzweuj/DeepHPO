/**
 * Next.js 服务端启动预热钩子
 * 在 Node.js 运行时启动时异步预加载 HPO 术语索引与同义词索引，
 * 避免首个用户请求承受冷启动解析开销。
 */

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;

  const [{ default: HPOSearchEngine }, { preloadSynonymData }, { default: logger }] =
    await Promise.all([
      import('./lib/hpoSearchEngine'),
      import('./lib/llmTwoRound'),
      import('./lib/logger'),
    ]);

  try {
    await HPOSearchEngine.getInstance().initialize();
    await preloadSynonymData();
  } catch (error) {
    logger.warn('启动预热失败，将在首次请求时重试:', error);
  }
}
