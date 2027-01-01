import { isTauri } from '@tauri-apps/api/core';
import { toolCommands as upstreamTools } from '@/upstream/commands';
import { t } from '../../hop-i18n';
import { DesktopOptionsDialog } from '../../ui/desktop-options-dialog';
import { replaceUpstreamCommands } from '../replace-upstream-commands';

export const toolCommands = isTauri() ? replaceUpstreamCommands(upstreamTools, [{
  id: 'tool:options',
  opensDialog: true,
  label: t('command.tool.options.label'),
  execute({ eventBus, wasm }) {
    new DesktopOptionsDialog(eventBus, () => (
      wasm.pageCount ? wasm.getDocumentFontCandidates() : []
    )).show();
  },
}]) : upstreamTools;
