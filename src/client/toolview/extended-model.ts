// Card classification for agy's advanced orchestration, checklist, focus & browser tools:
// swarm, run_workflow, schedule, manage_task, subagent lifecycle, update_steps/focus, and browser/devtools.
import { isScheduleToolName } from '../../common/background-types.ts';
import { formatChecklistMarkdown, parseChecklistSteps, summarizeChecklist } from '../../common/checklist.ts';
import { translateOr } from '../i18n-bridge.ts';
import { extractImagePathsFromText, num, pick } from './args.ts';
import type { CardBadge, MirrorCardModel } from './types.ts';

const SUBAGENT_TOOLS = new Set(['invoke_subagent', 'define_subagent', 'manage_subagents', 'send_message']);
const BROWSER_TOOLS = new Set([
	'open_browser_url', 'navigate_page', 'take_screenshot', 'capture_browser_screenshot',
	'read_browser_page', 'click', 'click_element', 'fill', 'fill_form', 'type_text',
	'press_key', 'evaluate_script', 'list_pages', 'new_page', 'select_page', 'close_page',
	'wait_for', 'hover', 'drag', 'scroll', 'browser_subagent',
]);

function badge(label: string | undefined, tone: CardBadge['tone'] = 'neutral'): CardBadge[] {
	return label && label.trim() !== '' ? [{ label: label.trim(), tone }] : [];
}

function classifyChecklistOrFocus(
	tool: string,
	input: Record<string, unknown>,
	desc: string | undefined,
	out: string,
	raw: string,
	server?: string,
): MirrorCardModel | null {
	if (tool === 'update_steps' || tool === 'todo_write' || Array.isArray(input.steps)) {
		const steps = parseChecklistSteps(input, out);
		if (steps.length > 0 || tool === 'update_steps' || tool === 'todo_write') {
			const sum = summarizeChecklist(steps);
			const progress = translateOr('tv.checklistProgress', '{done}/{total} steps', { done: sum.done, total: sum.total });
			const detail = sum.activeTitle
				? `${progress} · ${sum.activeTitle}`
				: (sum.inProgress > 1 ? `${progress} · ${translateOr('tv.checklistInProgress', '{count} in progress', { count: sum.inProgress })}` : progress);
			const badges: CardBadge[] = [
				...badge(progress, sum.done === sum.total && sum.total > 0 ? 'ok' : (sum.inProgress > 0 ? 'accent' : 'neutral')),
				...(sum.inProgress > 0 ? badge(translateOr('tv.checklistInProgress', '{count} in progress', { count: sum.inProgress }), 'accent') : []),
				...(sum.skipped > 0 ? badge(translateOr('tv.checklistSkipped', '{count} skipped', { count: sum.skipped }), 'neutral') : []),
				...(sum.failed > 0 ? badge(translateOr('tv.checklistFailed', '{count} failed', { count: sum.failed }), 'warn') : []),
			];
			const markdownOut = out !== '' && !/^OK$/i.test(out.trim()) ? out : formatChecklistMarkdown(steps);
			const cleanDesc = desc && /^steps:\s+/i.test(desc) ? desc.replace(/^steps:\s+/i, '') : desc;
			return { kind: 'checklist', tool, server, title: steps.length > 0 ? detail : (cleanDesc ?? detail), checklist: steps, badges, output: markdownOut, raw };
		}
	}
	if (tool === 'update_focus' || (typeof input.focus === 'string' && tool.includes('focus'))) {
		const rawFocus = pick(input, 'focus', 'Focus', 'title', 'Title');
		const focus = rawFocus ?? (desc && /^focus:\s+/i.test(desc) ? desc.replace(/^focus:\s+/i, '') : desc);
		return { kind: 'focus', tool, server, title: focus || tool.replace(/_/g, ' '), badges: badge(translateOr('tv.focus', 'Focus'), 'accent'), ...(focus ? { brief: focus } : {}), output: out !== '' && !/^OK$/i.test(out.trim()) ? out : '', raw };
	}
	return null;
}

function classifyOrchestrationCard(
	tool: string,
	input: Record<string, unknown>,
	desc: string | undefined,
	out: string,
	raw: string,
	server?: string,
): MirrorCardModel | null {
	if (tool === 'swarm') {
		const action = pick(input, 'action', 'Action') ?? 'status';
		const name = pick(input, 'name', 'Name', 'title', 'Title');
		const n = num(input, 'n', 'N');
		const tasks = Array.isArray(input.tasks) ? input.tasks : undefined;
		const brief = pick(input, 'brief', 'Brief', 'title', 'Title');
		const badges: CardBadge[] = [...badge(action, 'accent'), ...badge(name, 'ok'), ...badge(pick(input, 'workspace', 'Workspace')), ...badge(pick(input, 'model', 'Model')), ...(n !== undefined ? badge(`×${n}`) : tasks ? badge(`${tasks.length} tasks`) : [])];
		return { kind: 'swarm', tool, server, title: desc ?? (name ? `${action} · ${name}` : `swarm · ${action}`), badges, ...(brief ? { brief } : {}), output: out, raw };
	}
	if (tool === 'run_workflow') {
		const scriptPath = pick(input, 'ScriptPath', 'script_path', 'scriptPath');
		const script = pick(input, 'Script', 'script');
		const fileName = scriptPath ? scriptPath.split(/[/\\]/).pop() : undefined;
		return { kind: 'workflow', tool, server, title: pick(input, 'Description', 'description') ?? desc ?? fileName ?? 'Python workflow', badges: [...badge(fileName ?? (script ? 'inline python' : undefined), 'accent'), ...badge(pick(input, 'Cwd', 'cwd'))], ...(script ? { brief: script } : {}), ...(scriptPath ? { path: scriptPath } : {}), output: out, raw };
	}
	if (isScheduleToolName(tool)) {
		const cron = pick(input, 'CronExpression', 'cron_expression', 'cron');
		const secs = num(input, 'DurationSeconds', 'duration_seconds');
		const cond = pick(input, 'TimerCondition', 'timer_condition');
		const prompt = pick(input, 'Prompt', 'prompt');
		const when = cron ? `cron: ${cron}` : (secs !== undefined ? `${secs}s timer` : 'schedule');
		return { kind: 'schedule', tool, server, title: desc ?? when, badges: [...badge(when, 'accent'), ...(input.IsDaemon === true || input.is_daemon === true ? badge('daemon', 'ok') : []), ...badge(cond && cond !== 'never' ? `cancel: ${cond}` : undefined)], ...(prompt ? { brief: prompt } : {}), output: out, raw };
	}
	if (tool === 'manage_task') {
		const action = pick(input, 'Action', 'action') ?? 'list';
		const taskId = pick(input, 'TaskId', 'task_id');
		const taskInput = pick(input, 'Input', 'input');
		return { kind: 'task', tool, server, title: desc ?? (taskId ? `${action} · ${taskId}` : action), badges: [...badge(action, action === 'kill' ? 'warn' : 'accent'), ...badge(taskId)], ...(taskInput ? { brief: taskInput } : {}), output: out, raw };
	}
	return null;
}

export function classifyExtendedCard(
	tool: string,
	input: Record<string, unknown>,
	desc: string | undefined,
	out: string,
	raw: string,
	server?: string,
): MirrorCardModel | null {
	const planning = classifyChecklistOrFocus(tool, input, desc, out, raw, server);
	if (planning !== null) return planning;
	const orch = classifyOrchestrationCard(tool, input, desc, out, raw, server);
	if (orch !== null) return orch;
	if (SUBAGENT_TOOLS.has(tool)) {
		const role = pick(input, 'Role', 'role', 'Name', 'name');
		const typeName = pick(input, 'TypeName', 'typeName');
		const action = pick(input, 'Action', 'action');
		const recipient = pick(input, 'Recipient', 'recipient');
		const model = pick(input, 'Model', 'model');
		const workspace = pick(input, 'Workspace', 'workspace');
		const body = pick(input, 'Prompt', 'prompt', 'Message', 'message', 'Description', 'description');
		const title = desc ?? (role && typeName ? `${role} (${typeName})` : role ?? typeName ?? (recipient ? `→ ${recipient}` : action ? `${tool} · ${action}` : tool));
		return { kind: 'subagent', tool, server, title, badges: [...badge(tool === 'invoke_subagent' ? undefined : tool, 'accent'), ...badge(action), ...badge(typeName), ...badge(model && model !== 'inherit' ? model : undefined), ...badge(workspace && workspace !== 'inherit' ? workspace : undefined, 'ok'), ...badge(recipient)], ...(body ? { brief: body } : {}), output: out, raw };
	}
	const isBrowserServer = server !== undefined && /browser|chrome|playwright|puppeteer/i.test(server);
	if (BROWSER_TOOLS.has(tool) || isBrowserServer) {
		const url = pick(input, 'Url', 'url', 'PageUrl', 'pageUrl');
		const selector = pick(input, 'Selector', 'selector', 'Element', 'element', 'Text', 'text', 'Value', 'value');
		const script = pick(input, 'Script', 'script', 'Function', 'function', 'Expression', 'expression');
		const images = extractImagePathsFromText(out);
		return { kind: 'browser', tool, server, title: desc ?? url ?? selector ?? tool.replace(/_/g, ' '), badges: [...badge(tool, 'accent'), ...badge(server)], ...(url ? { url } : {}), ...(script || selector ? { brief: script ?? selector } : {}), ...(images[0] ? { imagePath: images[0], imagePaths: images } : {}), output: out, raw };
	}
	return null;
}
