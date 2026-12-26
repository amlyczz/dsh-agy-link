// Map an agy_tool mirror step onto the card model the renderers consume.

import { cleanToolOutput } from '../../common/tool-output.ts';
import { isImageFile } from '../images.ts';
import { extractImagePathsFromText, mirrorInfo, num, parsedArgsRaw, pick, resultText } from './args.ts';
import { unwrapToolPayload, type ToolPayload } from './payload.ts';
import { classifyExtendedCard } from './extended-model.ts';
import { relativize } from './format.ts';
import type { CardKind, MirrorCardModel, ToolBlock, ToolResultBlock } from './types.ts';

const TERMINAL_TOOLS = new Set(['run_command', 'bash', 'execute_command', 'ops_bash', 'sh', 'shell', 'pwsh', 'powershell', 'shell_command']);
const DIFF_TOOLS = new Set(['replace_file_content', 'edit_file', 'replace_in_file', 'edit', 'write_to_file', 'write_file', 'create_file', 'write', 'apply_patch']);
const READ_TOOLS = new Set(['read_file', 'view_file', 'read', 'open_file']);
const SEARCH_TOOLS = new Set(['find_by_name', 'glob', 'ops_glob', 'search_files', 'grep_search', 'search', 'ops_grep', 'search_file_content', 'grep', 'search_web', 'web_search']);
const LIST_TOOLS = new Set(['list_dir', 'ls', 'list_directory']);
const DELETE_TOOLS = new Set(['delete_file', 'remove_file', 'rm']);
const QUESTION_TOOLS = new Set(['ask_question', 'ask_user_question', 'ask', 'question']);

function parseMaybeClientArray(raw: unknown): unknown[] | undefined {
	if (Array.isArray(raw)) return raw;
	if (typeof raw === 'string' && raw.trim() !== '') {
		try {
			const parsed: unknown = JSON.parse(raw);
			if (Array.isArray(parsed)) return parsed;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function parseCardQuestions(raw: unknown): Array<{ question?: string; options?: string[]; is_multi_select?: boolean }> {
	const list = parseMaybeClientArray(raw) ?? [];
	return list
		.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
		.map((item) => {
			const rawOpts = parseMaybeClientArray(item.options ?? item.Options);
			const options = rawOpts?.map((o) => {
				if (typeof o === 'string') return o;
				if (o && typeof o === 'object' && typeof (o as { label?: unknown }).label === 'string') {
					return (o as { label: string }).label;
				}
				return '';
			}).filter((s) => s !== '');
			const question = typeof item.question === 'string' ? item.question : (typeof item.Question === 'string' ? item.Question : undefined);
			const isMulti = item.is_multi_select === true || item.multi_select === true || item.multiSelect === true;
			return {
				...(question !== undefined ? { question } : {}),
				...(options !== undefined ? { options } : {}),
				is_multi_select: isMulti,
			};
		});
}
const IMAGE_TOOLS = new Set(['generate_image', 'create_image', 'render_image']);

function buildCardModel(block: ToolBlock, info: ReturnType<typeof mirrorInfo>, payload: ToolPayload, cwd?: string, home?: string): MirrorCardModel {
	if (info === null) {
		return { kind: 'generic', title: 'agy_tool', output: payload.text, raw: parsedArgsRaw(block) };
	}
	const { tool, input } = info;
	// agy wraps every result in a status envelope (Created At / Completed At /
	// Command exited with code N / Command output:) and numbers file reads. The
	// card must show the payload, not the envelope: the collapsed preview used
	// to read "Created At: …" instead of the command's first real output line.
	const out = payload.text;
	const desc = pick(input, 'Description', 'description', 'toolAction', 'toolSummary', 'Instruction', 'instruction');

	if (tool === 'invoke_subagent') {
		const directRole = pick(input, 'Role', 'role');
		const directTypeName = pick(input, 'TypeName', 'typeName');
		const prompt = pick(input, 'Prompt', 'prompt') ?? '';
		if ((directTypeName && /image[-_\s]?gen/i.test(directTypeName)) || (directRole && /image[-_\s]?gen/i.test(directRole))) {
			const paths = extractImagePathsFromText(out);
			const imageName = pick(input, 'ImageName', 'image_name', 'name') ?? (paths[0]?.split(/[/\\]/).pop() || 'image');
			const ratio = pick(input, 'AspectRatio', 'aspect_ratio') ?? '1:1';
			return {
				kind: 'image',
				tool,
				server: info.server,
				title: desc ?? `Generate Image · ${imageName}`,
				prompt,
				imageName,
				aspectRatio: ratio,
				...(paths[0] ? { imagePath: paths[0], imagePaths: paths } : {}),
				output: out,
				raw: parsedArgsRaw(block),
			};
		}
	}
	const extended = classifyExtendedCard(tool, input, desc, out, parsedArgsRaw(block), info.server);
	if (extended !== null) return extended;
	if (QUESTION_TOOLS.has(tool)) {
		const questionsRaw = (input as Record<string, unknown>).questions ?? (input as Record<string, unknown>).Questions;
		const questions = parseCardQuestions(questionsRaw);
		const firstQ = questions[0];
		const qTitle = firstQ?.question ?? desc ?? 'Ask Question';
		return {
			kind: 'question',
			tool,
			server: info.server,
			title: qTitle,
			output: out,
			questions,
			raw: parsedArgsRaw(block),
		};
	}
	if (IMAGE_TOOLS.has(tool)) {
		const prompt = pick(input, 'Prompt', 'prompt') ?? '';
		const name = pick(input, 'ImageName', 'image_name', 'name') ?? 'image';
		const ratio = pick(input, 'AspectRatio', 'aspect_ratio') ?? '1:1';
		const paths = extractImagePathsFromText(out);
		return {
			kind: 'image',
			tool,
			server: info.server,
			title: desc ?? `Generate Image · ${name}`,
			prompt,
			imageName: name,
			aspectRatio: ratio,
			...(paths[0] ? { imagePath: paths[0], imagePaths: paths } : {}),
			output: out,
			raw: parsedArgsRaw(block),
		};
	}
	if (TERMINAL_TOOLS.has(tool)) {
		const command = pick(input, 'CommandLine', 'command_line', 'command', 'cmd', 'Cmd')
			?? (desc && desc.startsWith('$ ') ? desc.replace(/\s*·\s*.*$/, '').replace(/^\$\s*/, '') : undefined)
			?? JSON.stringify(input);
		const cwdVal = pick(input, 'Cwd', 'cwd', 'WorkingDirectory', 'working_directory', 'workdir', 'WorkDir') ?? cwd;
		const rowTitle = desc !== undefined && !desc.startsWith('$ ') && desc !== command ? desc + ' · ' + command : command;
		return {
			kind: 'terminal',
			tool,
			server: info.server,
			title: rowTitle,
			command,
			...(cwdVal !== undefined ? { cwd: cwdVal } : {}),
			output: out,
		};
	}
	if (DIFF_TOOLS.has(tool)) {
		const rawPath = pick(input, 'TargetFile', 'target_file', 'path', 'file_path', 'Path', 'FilePath', 'AbsolutePath', 'targetFile', 'filename', 'FileName') ?? 'file';
		const path = relativize(rawPath, cwd, home);
		const oldText = pick(input, 'TargetContent', 'target_content', 'old_string', 'oldText', 'OldString', 'OldText', 'targetContent') ?? null;
		const newText = pick(input, 'ReplacementContent', 'replacement_content', 'new_string', 'newText', 'content', 'NewString', 'NewText', 'Content', 'replacementContent', 'CodeContent', 'code_content', 'contents', 'FileContents', 'codeContent') ?? '';
		const action = (tool === 'write_to_file' || tool === 'write_file' || tool === 'create_file') ? 'Write' : 'Edit';
		const isGenericDesc = desc !== undefined && /^(file edit|editing file|write file|writing file|file write|edit file|editing|writing|file create|creating file)$/i.test(desc.trim());
		const title = desc !== undefined && !isGenericDesc && !desc.includes(path)
			? `${action} ${path} · ${desc}`
			: `${action} ${path}`;
		return { kind: 'diff', tool, server: info.server, title, path: rawPath, oldText, newText, output: out };
	}
	if (READ_TOOLS.has(tool)) {
		const path = pick(input, 'AbsolutePath', 'absolute_path', 'TargetFile', 'target_file', 'path', 'file_path', 'filename', 'Path', 'FilePath', 'FileName', 'targetFile') ?? '';
		const offset = num(input, 'offset', 'Offset') ?? num(input, 'StartLine', 'start_line');
		const line = offset !== undefined ? (offset > 0 && (tool === 'view_file' || tool === 'read_file') ? offset : offset + 1) : undefined;
		const isImg = isImageFile(path);
		return {
			kind: isImg ? 'image' : 'read',
			tool,
			server: info.server,
			title: desc ? `${desc} · ${path}` : path !== '' ? 'Read ' + path : 'Read',
			path,
			output: out,
			isImage: isImg,
			imagePath: isImg ? path : undefined,
			prompt: desc,
			imageName: path.split(/[/\\]/).pop() || 'image',
			...(path !== '' ? { location: { path, ...(line !== undefined ? { line } : {}) } } : {}),
		};
	}
	if (SEARCH_TOOLS.has(tool)) {
		const rawPat = input.query ?? input.Query ?? input.pattern ?? input.Pattern ?? input.regex ?? input.Regex ?? input.QueryString;
		const q = Array.isArray(rawPat) ? rawPat.join(', ') : (typeof rawPat === 'string' ? rawPat : (pick(input, 'query', 'Query', 'pattern', 'Pattern', 'regex', 'Regex', 'QueryString') ?? ''));
		return { kind: 'search', tool, server: info.server, title: desc ?? (q !== '' ? 'Search ' + q : 'Search'), output: out };
	}
	if (LIST_TOOLS.has(tool)) {
		const path = pick(input, 'DirectoryPath', 'directory_path', 'path', 'directory', 'Path', 'Directory', 'SearchDirectory', 'search_directory', 'AbsolutePath') ?? '';
		return { kind: 'list', tool, server: info.server, title: desc ?? (path !== '' ? 'List ' + path : 'List directory'), output: out };
	}
	if (DELETE_TOOLS.has(tool)) {
		const path = pick(input, 'TargetFile', 'target_file', 'path', 'file_path', 'Path', 'FilePath', 'AbsolutePath') ?? '';
		return { kind: 'delete', tool, server: info.server, title: desc ?? 'Delete ' + path, output: out };
	}
	const defaultTitle = info.server ? `${info.server}: ${tool}` : (tool !== '' ? tool : 'agy_tool');
	const title = desc ?? defaultTitle;
	return { kind: 'generic', tool, server: info.server, title, output: out, raw: parsedArgsRaw(block) };
}

/**
 * The reverse MCP bridge registers DSH's own tools inside agy as
 * `mcp_dsh-tools-<port>_<tool>`. Once unwrapped they are ordinary names
 * (`pwsh`, `read`, `edit`), so the card needs to SAY where the tool came from —
 * otherwise a DSH `pwsh` call is indistinguishable from agy's own
 * `run_command`, and the same run mixes two different execution engines.
 */
function bridgeBadge(server: string | undefined): readonly { label: string; tone: 'accent' }[] | undefined {
	return server !== undefined && /^dsh(?:-tools)?(?:-\d+(?:-[a-f0-9]+)?)?$/.test(server) ? [{ label: 'DSH', tone: 'accent' }] : undefined;
}

interface CachedCardModel {
	argsRaw: string;
	contentRef: unknown;
	contentLen: number;
	lastText: unknown;
	cwd: string | undefined;
	home: string | undefined;
	model: MirrorCardModel;
}

const cardModelCache = new WeakMap<ToolBlock, CachedCardModel>();

function contentMeta(block: ToolBlock): { ref: unknown; len: number; lastText: unknown } {
	const content = (block as ToolResultBlock).content;
	if (!Array.isArray(content)) return { ref: content, len: -1, lastText: undefined };
	const last = content.length > 0 ? (content[content.length - 1] as { text?: unknown } | undefined) : undefined;
	return { ref: content, len: content.length, lastText: last?.text };
}

/**
 * One render, one decode: the payload is parsed here so the builders see the
 * tool's answer rather than the JSON envelope that carried it. Cached per
 * ToolBlock reference so streaming parent re-renders never re-parse unchanged
 * historical tool cards.
 */
export function mirrorCardModel(block: ToolBlock, cwd?: string, home?: string): MirrorCardModel {
	const argsRaw = parsedArgsRaw(block);
	const meta = contentMeta(block);
	if (typeof block === 'object' && block !== null) {
		const cached = cardModelCache.get(block);
		if (
			cached !== undefined &&
			cached.argsRaw === argsRaw &&
			cached.contentRef === meta.ref &&
			cached.contentLen === meta.len &&
			cached.lastText === meta.lastText &&
			cached.cwd === cwd &&
			cached.home === home
		) {
			return cached.model;
		}
	}
	const info = mirrorInfo(block);
	const payload = unwrapToolPayload(cleanToolOutput(info?.tool ?? '', resultText(block)).body);
	const model = buildCardModel(block, info, payload, cwd, home);
	const badge = bridgeBadge(model.server);
	const withBadge = badge === undefined || model.badges !== undefined ? model : { ...model, badges: badge };
	const finalModel = payload.images.length > 0 ? { ...withBadge, images: payload.images } : withBadge;
	if (typeof block === 'object' && block !== null) {
		cardModelCache.set(block, {
			argsRaw,
			contentRef: meta.ref,
			contentLen: meta.len,
			lastText: meta.lastText,
			cwd,
			home,
			model: finalModel,
		});
	}
	return finalModel;
}

