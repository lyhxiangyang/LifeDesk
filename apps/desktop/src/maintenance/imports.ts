import { operations, type ImportOptions, type ImportResult } from '../operations';
import type { ToolProps } from '../shell/extensions';
import { fileNameError } from './common';

export async function planCopy(run: ToolProps['run'], folder: string, options: ImportOptions) {
  const error = fileNameError(folder);
  if (error) throw new Error(error);
  const preview = await run(() => operations.planImport(folder, options));
  if (preview && options.signal?.aborted) {
    await operations.discardImport(preview.id);
    return null;
  }
  return preview;
}

export async function publishCopy(
  host: Pick<ToolProps, 'run' | 'refresh'>,
  planId: string,
  options: ImportOptions,
): Promise<ImportResult> {
  const result = await host.run(() => operations.executeImport(planId, options));
  // Publishing is final even if cancellation or a refresh failure raced it.
  if (!result.vault) return result;
  try {
    await host.refresh(undefined, result.vault);
    return result;
  } catch {
    return {
      ...result,
      warnings: [...result.warnings, '副本已导入，知识库列表尚未刷新。打开时会再次刷新。'],
    };
  }
}
