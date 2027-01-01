import type { ShellTools } from './extensions';
import { providers, providerTerms, type ProviderId } from './providers';

const effortTerms = '推理强度 思考深度 reasoning effort';

export const sections = {
  general: ['通用', 'general', '偏好 常规 基本设置'],
  shortcuts: ['快捷键', 'shortcuts', '键盘 热键 按键 shortcut'],
  vaults: ['本地知识库', 'folder', '打开 新建 文件夹 目录 刷新 扫描 vault'],
  import: ['导入与副本', 'import', 'Obsidian 笔记 复制 预检 导入报告'],
  attachments: ['清理无引用附件', 'directory', '图片 回收站 未引用 清理记录'],
  scope: ['AI 读取范围', 'note', '授权 权限 隐私 各库 绑定 停用 整理 对话'],
  services: [
    '模型服务',
    'chat',
    '全局默认 连接测试 模型名称 账户 账号 ' +
      effortTerms +
      ' ' +
      providers.map(providerTerms).join(' '),
  ],
  usage: ['AI 成本与索引', 'usage', '本地索引 重建 用量 费用 估算 请求记录 token'],
  backup: ['备份与恢复', 'directory', '本机状态 异常写入 记录 核对 改名 还原'],
};
export type Section = keyof typeof sections;

function tokens(query: string) {
  return query.normalize('NFKC').trim().toLowerCase().split(/\s+/);
}

function matches(term: string, aliases: string) {
  return tokens(aliases).some((word) => {
    let index = -1;
    for (const char of term) {
      index = word.indexOf(char, index + 1);
      if (index < 0) return false;
    }
    return true;
  });
}

// Match only built-in labels and aliases, never values from the user's settings or vaults.
export function matchSections(available: Section[], query: string) {
  const terms = tokens(query);
  return available.filter((key) => {
    const [label, , aliases] = sections[key];
    return terms.every((term) => matches(term, label.replaceAll(' ', '') + ' ' + aliases));
  });
}

export function serviceTarget(query: string): ProviderId | 'effort' | undefined {
  const terms = tokens(query).filter((term) => term !== 'ai' && term.length > 1);
  if (!terms.length) return;
  // A bare "OpenCode" is the existing API preset. "OpenCode Go" has its own row.
  if (terms.includes('opencode') && !terms.includes('go')) return 'api';
  if (terms.length === 1 && terms[0] === 'api') return 'api';
  const target = providers.find((provider) =>
    terms.every((term) => matches(term, providerTerms(provider))),
  );
  if (target) return target.id;
  if (terms.some((term) => matches(term, effortTerms))) return 'effort';
}

export function targetName(target: ProviderId | 'effort') {
  if (target === 'effort') return '推理强度';
  if (target === 'api') return '自定义 API';
  return providers.find((provider) => provider.id === target)?.name;
}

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
