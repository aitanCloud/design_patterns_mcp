/**
 * Repository Interfaces
 * Defines contracts for data access layer
 */

import { Pattern } from '../models/pattern.js';
import {
  Relationship,
  CreateRelationshipInput,
  UpdateRelationshipInput,
} from '../models/relationship.js';

export interface SearchResult {
  pattern: Pattern;
  score: number;
  highlights?: string[];
}

export interface RelationshipRepository {
  findByPatternId(patternId: string): Promise<Relationship[]>;
  findById(id: string): Promise<Relationship | null>;
  create(relationship: CreateRelationshipInput): Promise<Relationship>;
  update(id: string, relationship: UpdateRelationshipInput): Promise<Relationship | null>;
  delete(id: string): Promise<void>;
  findAll(): Promise<Relationship[]>;
}
