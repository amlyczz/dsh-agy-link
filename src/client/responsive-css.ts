// Three-tier responsive styles & Samsung Galaxy Z Fold cover/unfolded/landscape
// layout rules composed at the end of GLOBAL_CSS.

export const RESPONSIVE_CSS = `
.agy-console {
	container-type: inline-size;
	container-name: agy-console;
}
.agy-console.agy-console-stacked {
	container-name: agy-console-stacked;
}
.agy-account-grid {
	display: grid;
	grid-template-columns: 1fr;
	gap: 8px;
	width: 100%;
	min-width: 0;
	box-sizing: border-box;
}
.agy-account-grid > .agy-card-hover,
.agy-account-grid > .agy-drag-item > .agy-card-hover {
	margin-bottom: 0 !important;
	width: 100%;
	min-width: 0;
	box-sizing: border-box;
	flex: 1 1 auto;
	display: flex;
	flex-direction: column;
}
.agy-account-grid .agy-card-meta {
	min-height: 22px;
}
.agy-account-grid .agy-card-alias {
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.agy-account-grid .agy-card-body {
	flex: 1 1 auto;
	display: flex;
	flex-direction: column;
	min-width: 0;
}
.agy-card-hover:has(.agy-overflow-menu) {
	position: relative;
	z-index: 25;
	contain: style;
}
.agy-console-tabs-wrap {
	position: sticky;
	top: 0;
	z-index: 15;
	background: var(--agy-bg-panel);
	padding: 12px 0 10px 0;
	margin: 0 0 6px 0;
}
.agy-console-tabs {
	position: sticky;
	top: 0;
	z-index: 6;
}
.agy-toolbar {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
	flex-wrap: wrap;
	min-width: 0;
}
.agy-card-email {
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.agy-overflow-wrap {
	position: relative;
	display: inline-flex;
	flex-shrink: 0;
}
.agy-overflow-menu {
	position: absolute;
	right: 0;
	top: calc(100% + 4px);
	z-index: 30;
	min-width: 172px;
	max-width: calc(100vw - 24px);
	background: var(--agy-bg-panel);
	border: 1px solid var(--agy-border-card);
	border-radius: 8px;
	box-shadow: var(--agy-shadow-modal);
	padding: 4px;
	display: flex;
	flex-direction: column;
	gap: 2px;
}
.agy-overflow-item {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
	width: 100%;
	border: none;
	background: transparent;
	color: var(--agy-text-primary);
	font-size: 12px;
	font-weight: 500;
	text-align: left;
	padding: 6px 8px;
	border-radius: 5px;
	cursor: pointer;
	font-family: inherit;
}
.agy-overflow-item:disabled {
	opacity: 0.45;
	cursor: default;
}
.agy-overflow-item[data-danger="true"] {
	color: var(--agy-danger-text);
}
.agy-overflow-sep {
	height: 1px;
	background: var(--agy-border-divider);
	margin: 2px 4px;
}
.agy-disclosure-btn {
	display: inline-flex;
	align-items: center;
	gap: 5px;
	border: none;
	background: transparent;
	color: var(--agy-text-secondary);
	font-size: 11.5px;
	font-weight: 600;
	cursor: pointer;
	padding: 2px 0;
	font-family: inherit;
}

@media (hover: hover) {
	.agy-overflow-item:hover:not(:disabled) {
		background: var(--agy-bg-btn-hover);
	}
	.agy-disclosure-btn:hover {
		color: var(--agy-text-primary);
	}
}

@container agy-console (min-width: 480px) {
	.agy-account-grid .agy-card-head {
		flex-wrap: nowrap !important;
	}
	.agy-account-grid .agy-card-title-cluster {
		flex: 1 1 auto;
		min-width: 0;
		flex-wrap: nowrap !important;
		overflow: hidden;
	}
}

/* Wide console containers (Plugins page, desktop modal, Z Fold unfolded): 2-column account grid.
   Scoped to container width so narrow hosts auto-stack; .agy-console-stacked (DSH Settings) stays 1-column. */
@container agy-console (min-width: 720px) {
	.agy-account-grid {
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 10px;
		align-items: stretch;
	}
	.agy-account-grid .agy-quota-line > span:first-child {
		width: 56px !important;
	}
	.agy-account-grid .agy-quota-line > div:nth-child(2) {
		min-width: 44px;
		margin: 0 6px !important;
	}
	.agy-account-grid .agy-quota-line > div:nth-child(4) {
		width: 132px !important;
		min-width: 132px !important;
		max-width: 132px !important;
	}
}

@container agy-console (min-width: 900px) {
	.agy-account-grid .agy-quota-line > div:nth-child(4) {
		width: 146px !important;
		min-width: 146px !important;
		max-width: 146px !important;
	}
}

/* Z Fold unfolded inner display & small tablets: viewport-sized modal panel */
@media (min-width: 720px) {
	.agy-modal-panel {
		max-width: min(94vw, 840px);
	}
}

@media (min-width: 960px) {
	.agy-modal-panel {
		max-width: min(92vw, 900px);
	}
}

/* Z Fold unfolded landscape & short viewports */
@media (max-height: 720px) and (min-width: 521px) {
	.agy-modal-backdrop {
		padding: 8px 12px !important;
	}
	.agy-modal-panel {
		max-height: calc(100dvh - 16px) !important;
	}
	.agy-modal-head {
		padding: 8px 14px !important;
	}
	.agy-modal-body {
		padding: 0 12px 14px 12px !important;
	}
	.agy-console-tabs-wrap {
		padding: 8px 0 8px 0;
		margin-bottom: 4px;
	}
}

/* Compact viewports & phone headers (keeps Z Fold cover full-height sheet) */
@media (max-width: 680px) {
	.agy-session-status-label {
		display: none !important;
	}
	.agy-session-status-btn {
		padding: 4px 6px !important;
		min-width: 0 !important;
	}
	.agy-modal-backdrop {
		padding: 0 !important;
		align-items: stretch !important;
		justify-content: stretch !important;
	}
	.agy-modal-panel {
		width: 100% !important;
		max-width: none !important;
		height: 100dvh !important;
		max-height: 100dvh !important;
		border: 0 !important;
		border-radius: 0 !important;
	}
	.agy-modal-head {
		padding: 12px 14px !important;
		padding-top: max(12px, env(safe-area-inset-top)) !important;
	}
	.agy-modal-body {
		scrollbar-gutter: auto;
		padding: 0 10px calc(18px + env(safe-area-inset-bottom)) 10px !important;
		-webkit-overflow-scrolling: touch;
	}
}

/* Cover display / mobile layout (Z Fold cover 320-375px .. 520px) */
@media (max-width: 520px) {
	.agy-row {
		flex-wrap: wrap !important;
		flex-direction: column !important;
		align-items: stretch !important;
		gap: 8px !important;
	}
	.agy-row > * {
		min-width: 0 !important;
	}
	.agy-seg-group {
		display: flex !important;
		width: 100% !important;
		box-sizing: border-box !important;
	}
	.agy-seg-group > button {
		flex: 1 1 0 !important;
		min-width: 0 !important;
		padding-left: 6px !important;
		padding-right: 6px !important;
	}
	.agy-seg-group[data-count="4"],
	.agy-seg-group[data-count="5"],
	.agy-seg-group[data-count="6"] {
		display: grid !important;
		grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
		gap: 3px !important;
	}
	:is(.agy-console, .agy-modal-panel) input {
		min-width: 0 !important;
		flex: 1 1 140px !important;
	}
	:is(.agy-console, .agy-modal-panel) .agy-select {
		flex: 1 1 0 !important;
		min-width: 0 !important;
		max-width: none !important;
		height: 34px !important;
	}
	:is(.agy-console, .agy-modal-panel) .agy-btn {
		min-height: 32px;
	}
	.agy-submodel-row {
		flex-wrap: wrap;
		gap: 4px 8px;
	}
	.agy-quota-line {
		display: grid !important;
		grid-template-columns: auto 1fr auto auto !important;
		grid-template-areas:
			"label . pct reset"
			"bar bar bar bar" !important;
		align-items: center !important;
		gap: 4px 6px !important;
	}
	.agy-quota-line > span:first-child {
		grid-area: label;
		width: auto !important;
		white-space: nowrap !important;
	}
	.agy-quota-line > div:nth-child(2) {
		grid-area: bar;
		margin: 0 !important;
		width: 100% !important;
	}
	.agy-quota-line > span:nth-child(3) {
		grid-area: pct;
	}
	.agy-quota-line > div:nth-child(4) {
		grid-area: reset;
		width: auto !important;
		min-width: 0 !important;
		margin-left: 0 !important;
	}
	.agy-card-email {
		max-width: 170px;
	}
	.agy-toolbar {
		flex-direction: column !important;
		align-items: stretch !important;
	}
	.agy-header-actions {
		display: grid !important;
		grid-template-columns: 1fr 1fr;
		gap: 6px;
		width: 100%;
	}
	.agy-header-actions > button:first-child {
		grid-column: 1 / -1;
	}
	.agy-header-actions > button {
		width: 100%;
		justify-content: center;
	}
	.agy-card-actions {
		display: inline-flex !important;
		flex-wrap: nowrap !important;
		gap: 4px !important;
	}
	.agy-card-actions .agy-btn {
		min-height: 26px !important;
		padding: 2px 6px !important;
		font-size: 11px !important;
	}
}

/* Ultra-compact Z Fold cover portrait (<= 380px) */
@media (max-width: 380px) {
	.agy-console {
		font-size: 12px;
		padding: 0 2px 4px 2px;
	}
	.agy-modal-head {
		padding: 8px 10px !important;
		padding-top: max(8px, env(safe-area-inset-top)) !important;
	}
	.agy-modal-body {
		padding: 0 6px calc(14px + env(safe-area-inset-bottom)) 6px !important;
	}
	.agy-card-email {
		max-width: 130px;
	}
	.agy-console-tabs > button {
		padding: 5px 6px !important;
		font-size: 11px !important;
		gap: 3px !important;
	}
	.agy-quota-line {
		gap: 3px 5px !important;
	}
}
`;
