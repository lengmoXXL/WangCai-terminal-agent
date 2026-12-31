import type { FileClick, MachineState as ConnectionState, Profile, WorkspaceStatus } from '@lengmoxxl/sdk';
export type { Machine, Session } from '@lengmoxxl/sdk';
/** What a workspace's agent is doing, including a blocked run waiting for the user and a failed run. */
export type AgentStatus = WorkspaceStatus | 'blocked' | 'error';
/** What a terminal program may report through OSC 7501; clear resets the workspace to idle. */
export type ReportedStatus = AgentStatus | 'clear';
/** Which terminal protocol reported a status; OSC 7501 outranks shell integration's OSC 133. */
export type ReportSource = 'osc7501' | 'osc133';
/** One OSC 7501 record as the terminal node keeps it in snapshots. */
export interface ProgramStatusRecord { id?: string; state: string }

// The config this plugin accepts: main.ts declares a schema for the same fields.
export type Font = { family: string; size: number; lineHeight: number };
export type CodexSettings = { enabled: boolean; command: string; remoteCommand: string; args: string[] };
export type Settings = Profile & { font: Font; gpuAcceleration: boolean; images: { maxCount: number }; codex: CodexSettings };
export const maxImageBytes = 16 * 1024 * 1024;
export const imageTooLarge = `Image exceeds ${maxImageBytes / (1024 * 1024)} MiB`;
// machineId is the machine the workspace works on and cwd its directory there, for every kind. A codex
// workspace's terminal runs locally (its TUI talks to a codex app-server); no cwd yet means the prompt is up.
export interface Workspace { id: string; machineId: string; sessionId?: string; cwd?: string; name?: string; manual?: boolean; type?: 'codex' }
/** The machine a workspace's terminal runs on: codex drives a local TUI, every other kind a shell on its own machine. */
export const terminalMachineOf = (workspace: Workspace) => workspace.type === 'codex' ? 'local' : workspace.machineId;
export interface MachineState extends ConnectionState { machineId: string }
export interface Config { workspaces: Workspace[]; active?: string }
/** What a printed path is on the machine: the absolute path it resolves to, and whether something holds it. */
export interface MachinePath { path: string; exists: boolean }
export interface WangcaiAPI {
  click(sessionId: string, location: Pick<FileClick, 'path' | 'line' | 'column'>): Promise<void>;
  config(): Promise<Config>;
  states(): Promise<MachineState[]>;
  report(sessionId: string, status: ReportedStatus, source: ReportSource): Promise<void>;
  selectWorkspace(id: string): Promise<void>;
  address(machineId: string): Promise<string>;
  codexOpen(id: string, cwd: string): Promise<void>;
  codexDirectories(id: string, path: string): Promise<string[]>;
  detached(): Promise<string[]>;
  resolve(sessionId: string, paths: string[]): Promise<Record<string, MachinePath>>;
  image(sessionId: string, dataUrl: string): Promise<string>;
  onConfig(callback: (config: Config) => void): () => void;
  onState(callback: (state: MachineState) => void): () => void;
}
