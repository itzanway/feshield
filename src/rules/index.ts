import { architectureRules } from '../analyzers/architecture.js';
import { changeScopeRules } from '../analyzers/change-scope.js';
import { codeQualityRules } from '../analyzers/code-quality.js';
import { commentRules } from '../analyzers/comments.js';
import { componentRules } from '../analyzers/components.js';
import { dependencyRules } from '../analyzers/dependencies.js';
import { duplicationRules } from '../analyzers/duplication.js';
import { securityRules } from '../analyzers/security.js';
import { structureRules } from '../analyzers/structure.js';
import { stylingRules } from '../analyzers/styling.js';
import type { Rule } from '../core/types.js';

/** Every rule implementation, ordered by rule ID. */
export const ALL_RULES: Rule[] = [
  ...structureRules,
  ...componentRules,
  ...stylingRules,
  ...commentRules,
  ...duplicationRules,
  ...architectureRules,
  ...dependencyRules,
  ...codeQualityRules,
  ...securityRules,
  ...changeScopeRules,
].sort((a, b) => a.meta.id.localeCompare(b.meta.id));
