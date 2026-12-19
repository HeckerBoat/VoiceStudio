/**
 * 有声读物页「导入文件夹」的待处理队列。
 *
 * 与任务队列一样，状态放在模块级 Store 而不是页面组件里：悬浮待处理列表挂在
 * App 根部，用户切到其它页面时列表不会消失，也不会丢掉还没确认参数的 .md 文件。
 * 文件句柄无法持久化到 localStorage，所以只在本次会话内有效。
 */
import { Store } from '@tanstack/store';
import { useStore } from '@tanstack/react-store';

/**
 * 一条待导入的脚本文案。
 *
 * `file` 是系统文件选择框给的句柄，由页面读取后再送进导入流程。
 */
export type ScriptSource = { name: string; file: File };

/** 悬浮列表上的点击意图，交给有声读物页执行（页面此刻可能还没挂载）。 */
export type PendingQueueRequest = { kind: 'import'; source: ScriptSource } | { kind: 'skip' };

export type PendingQueueState = {
  /** 还没载入编辑器确认参数的 .md 文件，index 0 是下一个。 */
  files: ScriptSource[];
  /** 有声读物页正在导入或合成：列表里的按钮统一禁用。 */
  locked: boolean;
  /** 待处理列表点击后产生的意图。 */
  request: PendingQueueRequest | null;
};

export const pendingQueueStore = new Store<PendingQueueState>({
  files: [],
  locked: false,
  request: null,
});

export function usePendingQueue(): PendingQueueState {
  return useStore(pendingQueueStore);
}

function patch(next: Partial<PendingQueueState>): void {
  pendingQueueStore.setState((state) => ({ ...state, ...next }));
}

/** 批量导入文件夹后剩下的待确认文件（第一个已经载入编辑器）。 */
export function setPendingFiles(files: ScriptSource[]): void {
  patch({ files });
}

/** 取出指定位置的文件并从队列移除；下标越界返回 null。 */
export function takePendingFile(index: number): ScriptSource | null {
  const { files } = pendingQueueStore.state;
  const file = files[index] ?? null;
  if (!file) return null;
  patch({ files: files.filter((_, position) => position !== index) });
  return file;
}

/** 取出队头的下一个文件：合成或跳过后自动接续。 */
export function shiftPendingFile(): ScriptSource | null {
  return takePendingFile(0);
}

/** 清空整个待处理队列（连同未执行的点击意图）。 */
export function clearPendingFiles(): void {
  patch({ files: [], request: null });
}

export function setPendingLocked(locked: boolean): void {
  patch({ locked });
}

export function requestPendingQueue(request: PendingQueueRequest): void {
  patch({ request });
}

/** 页面取走意图后立刻清空，避免重复执行。 */
export function consumePendingRequest(): PendingQueueRequest | null {
  const { request } = pendingQueueStore.state;
  if (request) patch({ request: null });
  return request;
}
