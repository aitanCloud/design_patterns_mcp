/**
 * Pattern Matcher Service for Design Patterns MCP Server
 * Matches user queries to appropriate design patterns using multiple strategies
 */
import { DatabaseManager } from './database-manager.js';
import { VectorOperationsService } from './vector-operations.js';
import { PatternRecommendation } from '../models/recommendation.js';
import { PatternAnalyzer } from './pattern-analyzer.js';
import { CacheService } from './cache.js';
import { structuredLogger } from '../utils/logger.js';
import { parseTags } from '../utils/parse-tags.js';
import { EmbeddingServiceAdapter } from '../adapters/embedding-service-adapter.js';
import { simpleHashEmbedding } from '../strategies/embedding-strategy.js';
import { DynamicAlphaTuner } from '../handlers/hybrid-search-combiner.js';
import { RecommendationBuilder } from '../handlers/recommendation-builder.js';
import type { DynamicAlphaResult } from '../types/search-types.js';


// Define CodeAnalysisResult interface locally since it's not exported in compiled JS
interface CodeAnalysisResult {
  identifiedPatterns: {
    pattern: string;
    category: string;
    confidence: number;
    location?: {
      line?: number;
      column?: number;
      snippet?: string;
    };
    indicators: string[];
  }[];
  suggestedPatterns: {
    pattern: string;
    reason: string;
    confidence: number;
  }[];
  improvements: string[];
  antiPatterns?: {
    pattern: string;
    reason: string;
    severity: 'low' | 'medium' | 'high';
  }[];
}

interface PatternMatcherConfig {
  maxResults: number;
  minConfidence: number;
  useSemanticSearch: boolean;
  useKeywordSearch: boolean;
  useHybridSearch: boolean;
  semanticWeight: number;
  keywordWeight: number;
  useFuzzyRefinement?: boolean;
}

// Local interfaces for pattern matching
interface PatternSummary {
  id: string;
  name: string;
  category: string;
  description: string;
  complexity?: string;
  tags?: string[];
}

interface PatternRequest {
  id: string;
  query: string;
  categories?: string[];
  maxResults?: number;
  programmingLanguage?: string;
}

interface MatchResult {
  pattern: PatternSummary;
  confidence: number;
  matchType: 'semantic' | 'keyword' | 'hybrid';
  reasons: string[];
  metadata: {
    semanticScore?: number;
    keywordScore?: number;
    finalScore: number;
  };
}

export class PatternMatcher {
  private db: DatabaseManager;
  private vectorOps: VectorOperationsService;
  private config: PatternMatcherConfig;
  private patternAnalyzer: PatternAnalyzer;
  private embeddingAdapter: EmbeddingServiceAdapter | null = null;
  private cache: CacheService;
  private dynamicAlphaTuner: DynamicAlphaTuner;
  private recommendationBuilder: RecommendationBuilder;

  constructor(
    db: DatabaseManager,
    vectorOps: VectorOperationsService,
    config: PatternMatcherConfig,
    cache?: CacheService
  ) {
    this.db = db;
    this.vectorOps = vectorOps;
    this.config = config;
    this.patternAnalyzer = new PatternAnalyzer();
    this.cache = cache ?? new CacheService();
    // PatternMatcher's master threshold: two specific words (SPEC BR-14).
    this.dynamicAlphaTuner = new DynamicAlphaTuner(0.2);
    this.recommendationBuilder = new RecommendationBuilder(db);

    // Embedding adapter will be initialized lazily in generateQueryEmbedding
  }

  /**
   * Find patterns matching a user request
   */
  async findMatchingPatterns(request: PatternRequest): Promise<PatternRecommendation[]> {
    const startTime = Date.now();

    try {
      structuredLogger.debug('pattern-matcher', 'Starting pattern matching', {
        query: request.query,
        useFuzzyRefinement: this.config.useFuzzyRefinement,
        config: this.config
      });
      // Check cache first
      const cacheKey = `pattern_match:${request.query}:${JSON.stringify({
        categories: request.categories?.sort(),
        maxResults: request.maxResults,
        programmingLanguage: request.programmingLanguage,
      })}`;
      const cachedResult = this.cache.get(cacheKey);

      if (cachedResult) {
        structuredLogger.debug('pattern-matcher', 'Cache hit for pattern matching', {
          query: request.query,
          cacheKey,
          resultsCount: (cachedResult as PatternRecommendation[]).length
        });
        return cachedResult as PatternRecommendation[];
      }

      const matchingStartTime = Date.now();
      const matches = await this.performMatching(request);
      const matchingTime = Date.now() - matchingStartTime;

      const buildingStartTime = Date.now();
      const recommendations = this.buildRecommendations(matches, request);
      const buildingTime = Date.now() - buildingStartTime;

      const fuzzyTime = 0;

      // Sort by confidence and limit results
      const sortingStartTime = Date.now();
      recommendations.sort((a, b) => b.confidence - a.confidence);
      const finalResults = recommendations.slice(0, request.maxResults ?? this.config.maxResults);
      const sortingTime = Date.now() - sortingStartTime;

      // Cache the results for 30 minutes
      this.cache.set(cacheKey, finalResults, 1800000);

      const totalTime = Date.now() - startTime;

      structuredLogger.info('pattern-matcher', 'Pattern matching performance metrics', {
        query: request.query,
        totalTimeMs: totalTime,
        matchingTimeMs: matchingTime,
        buildingTimeMs: buildingTime,
        fuzzyTimeMs: fuzzyTime,
        sortingTimeMs: sortingTime,
        matchesFound: matches.length,
        recommendationsBuilt: recommendations.length,
        finalResultsCount: finalResults.length,
        semanticSearchEnabled: this.config.useSemanticSearch,
        keywordSearchEnabled: this.config.useKeywordSearch,
        hybridSearchEnabled: this.config.useHybridSearch,
        fuzzyRefinementEnabled: this.config.useFuzzyRefinement,
        avgConfidence: finalResults.length > 0
          ? (finalResults.reduce((sum, r) => sum + r.confidence, 0) / finalResults.length).toFixed(3)
          : '0.000'
      });

      return finalResults;
    } catch (error) {
      const totalTime = Date.now() - startTime;
      structuredLogger.error('pattern-matcher', 'Pattern matching failed', error as Error, {
        query: request.query,
        processingTimeMs: totalTime
      });
      throw error;
    }
  }

  /**
   * Perform pattern matching using configured strategies
   */
  private async performMatching(request: PatternRequest): Promise<MatchResult[]> {
    const alphaResult = this.dynamicAlphaTuner.calculateAlpha(request.query);

    structuredLogger.debug('pattern-matcher', 'Dynamic Alpha Tuning applied', {
      query: request.query.substring(0, 50),
      queryType: alphaResult.queryType,
      semanticAlpha: alphaResult.semanticAlpha.toFixed(3),
      keywordAlpha: alphaResult.keywordAlpha.toFixed(3),
      confidence: alphaResult.confidence.toFixed(3),
    });

    const allMatches: MatchResult[] = [];
    let semanticWeight = this.config.semanticWeight;
    let keywordWeight = this.config.keywordWeight;

    if (this.config.useHybridSearch) {
      semanticWeight = alphaResult.semanticAlpha;
      keywordWeight = alphaResult.keywordAlpha;
    }

    // Semantic search
    if (this.config.useSemanticSearch) {
      const semanticMatches = await this.semanticSearch(request);
      semanticMatches.forEach(match => {
        match.confidence *= semanticWeight;
        match.metadata.finalScore = match.confidence;
      });
      allMatches.push(...semanticMatches);
    }

    // Keyword search
    if (this.config.useKeywordSearch) {
      const keywordMatches = await this.keywordSearch(request);
      keywordMatches.forEach(match => {
        match.confidence *= keywordWeight;
        match.metadata.finalScore = match.confidence;
      });
      allMatches.push(...keywordMatches);
    }

    // If no matches found, try a broader keyword search
    if (allMatches.length === 0) {
      structuredLogger.warn('pattern-matcher', 'No matches found, trying broader search');
      const broadMatches = await this.broadKeywordSearch(request);
      allMatches.push(...broadMatches);
    }

    // Hybrid search (combine results)
    if (this.config.useHybridSearch && allMatches.length > 0) {
      return this.combineMatches(allMatches, alphaResult);
    }

    return allMatches;
  }

  /**
   * Perform semantic search using vector similarity
   */
  private async semanticSearch(request: PatternRequest): Promise<MatchResult[]> {
    try {
      // Generate embedding for the query
      const queryEmbedding = await this.generateQueryEmbedding(request.query);

      // Search for similar patterns
      const searchResults = this.vectorOps.searchSimilar(queryEmbedding, {
        categories: request.categories,
        minUsageCount: 0,
      });

      const matches = searchResults.map(result => ({
        pattern: {
          id: result.patternId,
          name: result.pattern?.name ?? 'Unknown Pattern',
          category: result.pattern?.category ?? 'Unknown',
          description: result.pattern?.description ?? 'No description available',
        },
        confidence: result.score,
        matchType: 'semantic' as const,
        reasons: [`Semantic similarity: ${(result.score * 100).toFixed(1)}%`],
        metadata: {
          semanticScore: result.score,
          finalScore: result.score,
        },
      }));

      return matches;
    } catch (error) {
      structuredLogger.error(
        'pattern-matcher',
        'Semantic search failed, falling back to keyword search',
        error as Error
      );
      // Fallback to keyword search if semantic fails
      return this.keywordSearch(request);
    }
  }

  /**
   * Perform keyword-based search
   */
  private async keywordSearch(request: PatternRequest): Promise<MatchResult[]> {
    try {
      const queryWords = await Promise.resolve(this.tokenizeQuery(request.query));
      const matches: MatchResult[] = [];

      // Build SQL query
      let sql = `
        SELECT id, name, category, description, complexity, tags
        FROM patterns
      `;
      const params: string[] = [];

      if (request.categories && request.categories.length > 0) {
        sql += ` WHERE category IN (${request.categories.map(() => '?').join(',')})`;
        params.push(...request.categories);
      }

      const patterns = this.db.query<{
        id: string;
        name: string;
        category: string;
        description: string;
        complexity: string;
        tags: string;
       }>(sql, params);

       for (const pattern of patterns) {
         const parsedTags = parseTags(pattern.tags);
         const score = this.calculateKeywordScore(queryWords, {
           id: pattern.id,
           name: pattern.name,
           category: pattern.category,
           description: pattern.description,
           complexity: pattern.complexity,
           tags: parsedTags,
         });
         const confidence = Math.min(score / 10, 0.99); // Normalize score, cap at 0.99

         if (confidence >= this.config.minConfidence) {
           const parsedPattern = {
             id: pattern.id,
             name: pattern.name,
             category: pattern.category,
             description: pattern.description,
             complexity: pattern.complexity,
             tags: parsedTags,
           };
           matches.push({
             pattern: parsedPattern,
             confidence,
             matchType: 'keyword' as const,
             reasons: this.generateKeywordReasons(queryWords, parsedPattern),
            metadata: {
              keywordScore: score,
              finalScore: confidence,
            },
          });
        }
      }

      return matches;
    } catch (error) {
      structuredLogger.error('pattern-matcher', 'Keyword search failed', error as Error);
      return [];
    }
  }

  /**
   * Perform broad keyword search (lower threshold, no category filter)
   */
  private async broadKeywordSearch(request: PatternRequest): Promise<MatchResult[]> {
    try {
      const queryWords = await Promise.resolve(this.tokenizeQuery(request.query));
      const matches: MatchResult[] = [];

      // Get all patterns (no category filter)
      const patterns = this.db.query<{
        id: string;
        name: string;
        category: string;
        description: string;
        complexity: string;
        tags: string;
      }>(`SELECT id, name, category, description, complexity, tags FROM patterns`);

      for (const pattern of patterns) {
        const parsedTags = parseTags(pattern.tags);
        const score = this.calculateKeywordScore(queryWords, {
          id: pattern.id,
          name: pattern.name,
          category: pattern.category,
          description: pattern.description,
          complexity: pattern.complexity,
          tags: parsedTags,
        });
        const confidence = Math.min(score / 10, 0.99);

        // Lower threshold for broad search
        if (confidence >= 0.01) {
          const parsedPattern = {
            id: pattern.id,
            name: pattern.name,
            category: pattern.category,
            description: pattern.description,
            complexity: pattern.complexity,
            tags: parsedTags,
          };
          matches.push({
            pattern: parsedPattern,
            confidence,
            matchType: 'keyword' as const,
            reasons: this.generateKeywordReasons(queryWords, parsedPattern),
            metadata: {
              keywordScore: score,
              finalScore: confidence,
            },
          });
        }
      }

      // Return top matches
      return matches.sort((a, b) => b.confidence - a.confidence).slice(0, 10);
    } catch (error) {
      structuredLogger.error('pattern-matcher', 'Broad keyword search failed', error as Error);
      return [];
    }
  }

  /**
    * Combine semantic and keyword matches using hybrid scoring
    */
    private combineMatches(matches: MatchResult[], alphaResult: DynamicAlphaResult): MatchResult[] {
      const patternMap = new Map<string, MatchResult[]>();

      for (const match of matches) {
        const existing = patternMap.get(match.pattern.id) ?? [];
        existing.push(match);
        patternMap.set(match.pattern.id, existing);
      }

      const combinedMatches: MatchResult[] = [];

      const semanticWeight = alphaResult?.semanticAlpha ?? this.config.semanticWeight;
      const keywordWeight = alphaResult?.keywordAlpha ?? this.config.keywordWeight;

      for (const [, patternMatches] of patternMap) {
        const semanticMatch = patternMatches.find(m => m.matchType === 'semantic');
        const keywordMatch = patternMatches.find(m => m.matchType === 'keyword');

        const semanticScore = semanticMatch?.metadata.semanticScore ?? 0;
        const keywordScoreRaw = keywordMatch?.metadata.keywordScore ?? 0;
        const keywordScore = Math.min(keywordScoreRaw / 10, 0.99);

        let finalScore = 0;
        if (semanticScore > 0 && keywordScore > 0) {
          finalScore = (semanticWeight * semanticScore + keywordWeight * keywordScore) /
                       (semanticWeight + keywordWeight);
        } else if (semanticScore > 0) {
          finalScore = semanticScore;
        } else if (keywordScore > 0) {
          finalScore = keywordScore;
        }

        finalScore = Math.min(Math.max(finalScore, 0), 1);

        const reasons = [...(semanticMatch?.reasons ?? []), ...(keywordMatch?.reasons ?? [])];

        combinedMatches.push({
          pattern: patternMatches[0].pattern,
          confidence: finalScore,
          matchType: 'hybrid' as const,
          reasons,
          metadata: {
            semanticScore,
            keywordScore,
            finalScore,
          },
        });
      }

      return combinedMatches;
    }

  /**
   * Build recommendations for the ranked matches (shared with the SearchMediator
   * pipeline: one RecommendationBuilder, D4).
   */
  private buildRecommendations(
    matches: MatchResult[],
    request: PatternRequest
  ): PatternRecommendation[] {
    return this.recommendationBuilder.buildRecommendations(matches, request);
  }

  /**
   * Generate query embedding using the same strategy as pattern embeddings
   */
  private async generateQueryEmbedding(query: string): Promise<number[]> {
    try {
      // Ensure adapter is initialized
      this.embeddingAdapter ??= new EmbeddingServiceAdapter({
        cacheEnabled: true,
        cacheTTL: 3600000, // 1 hour
        batchSize: 10,
        retryAttempts: 3,
        retryDelay: 1000,
        preferredStrategy: 'transformers',
        fallbackToSimple: true,
      });

      // Initialize if needed
      if (!(await this.embeddingAdapter.isReady())) {
        await this.embeddingAdapter.initialize();
      }

      // Use the embedding adapter to generate query embedding with the same strategy
      const embedding = await this.embeddingAdapter.generateEmbedding(query);

      if (!embedding || embedding.length === 0) {
        throw new Error('Empty embedding generated');
      }

      return embedding;
    } catch (error) {
      structuredLogger.error(
        'pattern-matcher',
        'Failed to generate query embedding, using fallback',
        error as Error
      );

      // Fallback to simple hash-based embedding if the adapter fails
      return this.generateFallbackEmbedding(query);
    }
  }

  /**
   * Fallback embedding generation using simple hash (legacy behavior)
   */
  private generateFallbackEmbedding(query: string): number[] {
    const embedding = simpleHashEmbedding(query);
    // Cache the embedding for 1 hour
    this.cache.setEmbeddings(query, embedding, 3600000);
    return embedding;
  }

  /**
   * Tokenize query for keyword search
   */
  private tokenizeQuery(query: string): string[] {
    return query
      .toLowerCase()
      .replace(/[^\w\s]/g, ' ')
      .split(/\s+/)
      .filter(word => word.length > 2);
  }

  /**
   * Calculate keyword matching score
   */
  private calculateKeywordScore(queryWords: string[], pattern: PatternSummary): number {
    let score = 0;
    const patternText = `${pattern.name} ${pattern.description} ${parseTags(pattern.tags).join(' ')}`.toLowerCase();

    for (const word of queryWords) {
      if (patternText.includes(word)) {
        score += 0.5; // Reduced from 1
      }

      // Bonus for exact matches in name
      if (pattern.name.toLowerCase().includes(word)) {
        score += 1; // Reduced from 2
      }

      // Bonus for category matches
      if (pattern.category.toLowerCase().includes(word)) {
        score += 0.5; // Reduced from 1.5
      }
    }

    return score;
  }

  /**
   * Generate reasons for keyword matches
   */
  private generateKeywordReasons(queryWords: string[], pattern: PatternSummary): string[] {
    const reasons: string[] = [];

    for (const word of queryWords) {
      if (pattern.name.toLowerCase().includes(word)) {
        reasons.push(`Pattern name contains "${word}"`);
      }
      if (pattern.description.toLowerCase().includes(word)) {
        reasons.push(`Pattern description mentions "${word}"`);
      }
      if (pattern.category.toLowerCase().includes(word)) {
        reasons.push(`Pattern category matches "${word}"`);
      }
    }

    return reasons.length > 0 ? reasons : ['Keyword-based pattern match'];
  }

  /**
   * Analyze code to detect patterns and suggest improvements
   */
  analyzeCode(code: string, language: string): CodeAnalysisResult {
    return this.patternAnalyzer.analyzeCode(code, language);
  }
}

// Default configuration
const DEFAULT_PATTERN_MATCHER_CONFIG: PatternMatcherConfig = {
  maxResults: 5,
  minConfidence: 0.3,
  useSemanticSearch: true,
  useKeywordSearch: true,
  useHybridSearch: true,
  semanticWeight: 0.7,
  keywordWeight: 0.3,
};

// Factory function
export function createPatternMatcher(
  db: DatabaseManager,
  vectorOps: VectorOperationsService,
  config?: Partial<PatternMatcherConfig>
): PatternMatcher {
  const finalConfig = { ...DEFAULT_PATTERN_MATCHER_CONFIG, ...config };
  return new PatternMatcher(db, vectorOps, finalConfig);
}
