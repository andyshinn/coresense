import { getMacroEngine, renderTemplate } from '../../shared/macros';
import type { MacroContext, RenderOptions, RenderResult } from '../../shared/macros/types';
import { stateHolder } from '../state/holder';
import { macrosStore } from './store';

export function renderMacro(idOrTemplate: string, context: MacroContext, opts?: RenderOptions): RenderResult {
  const macro = macrosStore.list().find((m) => m.id === idOrTemplate);
  const template = macro ? macro.template : idOrTemplate;
  // The in-memory settings, not app-settings.json: PUT /api/settings/app
  // updates the holder at once and writes the file fire-and-forget, so a
  // render made before (or after a failed) write would use the old unit.
  const engine = getMacroEngine(stateHolder().getAppSettings().distanceUnit);
  return renderTemplate(engine, template, context, opts);
}
