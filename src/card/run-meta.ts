import type { RunState } from './run-state';

export function runMetaText(state: RunState): string {
  const parts: string[] = [];
  if (state.contextUsage) {
    const remaining = Math.max(0, Math.min(100, 100 - state.contextUsage.percent));
    parts.push(`◫ ${remaining.toFixed(1)}%/${formatTokens(state.contextUsage.contextWindow)}`);
  } else if (state.model?.startsWith('agy/')) {
    parts.push('◫ unavailable');
  }
  if (state.model) parts.push(`🤖 ${state.model}`);
  if (state.elapsedMs !== undefined) parts.push(`⏱ ${formatDuration(state.elapsedMs)}`);
  if (state.usage?.costUsd !== undefined) parts.push(`💵 ${formatCost(state.usage.costUsd)}`);
  return parts.join(' · ');
}

function formatDuration(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function formatCost(costUsd: number): string {
  if (costUsd > 0 && costUsd < 0.0001) return '<$0.0001';
  return `$${costUsd.toFixed(4)}`;
}

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  }
  return String(Math.max(0, Math.round(tokens)));
}
