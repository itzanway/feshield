export const ACTION_REF: string;
export const WORKFLOW_PATH: string;
export const CONFIG_PATH: string;
export type Mode = 'warn' | 'errors' | 'strict';
export function parseRepo(input: string): string | undefined;
export function validBranch(branch: string): boolean;
export function workflowYaml(opts: { mode: Mode; cache?: boolean; keepReports?: boolean; codeScanning?: boolean }): string;
export function configYaml(opts: { mode: Mode; ignore?: string; tokens?: string; apiClient?: string; layers?: boolean }): string;
export function newFileUrl(repo: string, branch: string, filename: string, content: string): string;
