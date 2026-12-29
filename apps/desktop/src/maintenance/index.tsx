import type { ShellTools } from '../shell/extensions';
import { CleanupTool } from './CleanupTool';
import { ImportTool } from './ImportTool';
import { RenameTool } from './RenameTool';

export { CleanupTool, ImportTool, RenameTool };

export const maintenanceTools: ShellTools = {
  import: ImportTool,
  cleanup: CleanupTool,
  rename: RenameTool,
};
