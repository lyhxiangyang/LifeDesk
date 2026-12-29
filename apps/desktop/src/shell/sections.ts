import type { ShellTools } from './extensions';

export const sections = {
  general: ['通用', 'general'],
  shortcuts: ['快捷键', 'shortcuts'],
  vaults: ['本地知识库', 'folder'],
  import: ['导入与副本', 'folder'],
  attachments: ['清理无引用附件', 'directory'],
  scope: ['AI 读取范围', 'note'],
  services: ['模型服务', 'chat'],
  usage: ['AI 成本与索引', 'usage'],
  backup: ['备份与恢复', 'directory'],
};
export type Section = keyof typeof sections;
export function sectionFor(name: string | undefined, tools: ShellTools): Section {
  if (
    !name ||
    !Object.hasOwn(sections, name) ||
    (name === 'import' && !tools.import) ||
    (name === 'attachments' && !tools.cleanup)
  )
    return 'general';
  return name as Section;
}
