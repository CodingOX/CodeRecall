export interface LanguageRuntime {
  id: string;
  languages: readonly string[];
  canParse(language: string): boolean;
  getParser(language: string): Promise<unknown | null>;
  /** 可选：返回原始 grammar 对象，供主包用宿主 tree-sitter（0.25+）统一实例化 Parser，避免旧版 tree-sitter ABI 限制 */
  getGrammar?(language: string): Promise<unknown | null>;
}
