/**
 * Tool layer (S5) — barrel. Re-exports the 9 ToolHandler modules, the
 * ToolRegistry implementation, the LoopGuard, and the buildToolRegistry
 * factory. Consumers should import from this module rather than reaching
 * into individual tool files.
 *
 * @package   AgentForge
 */

export {
    LoopGuard,
    MAX_TOOL_ERRORS,
    MAX_TOOL_ROUNDS,
    canonicalJSON,
    hashCall,
    type Stop,
    type StopKind,
} from './loop-guard.ts';
