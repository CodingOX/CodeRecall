# 🧠 CodeRecall Architecture

> **CodeRecall** 是一个专为 AI 代码助手设计的语义检索引擎，结合了混合检索、上下文图扩展以及精确的 Token 打包控制策略。

以下是高度浓缩的核心架构流程图，展示了从索引构建到检索分析的完整生命周期。

## 🏗️ 核心架构图 (Core Pipeline)

```mermaid
flowchart TD
    %% --- Premium Aesthetics Definitions ---
    classDef client fill:#1E293B,stroke:#475569,stroke-width:2px,color:#F8FAFC,rx:8,ry:8;
    classDef entry fill:#2563EB,stroke:#1D4ED8,stroke-width:2px,color:#FFFFFF,shadow:true,rx:8,ry:8;
    classDef core fill:#7C3AED,stroke:#6D28D9,stroke-width:2px,color:#FFFFFF,shadow:true,rx:12,ry:12;
    classDef pipeline fill:#059669,stroke:#047857,stroke-width:2px,color:#FFFFFF,rx:6,ry:6;
    classDef logic fill:#D97706,stroke:#B45309,stroke-width:2px,color:#FFFFFF,rx:6,ry:6;
    classDef storage fill:#DC2626,stroke:#B91C1C,stroke-width:2px,color:#FFFFFF,shadow:true,rx:8,ry:8;
    classDef ext fill:#0D9488,stroke:#0F766E,stroke-width:2px,color:#FFFFFF,rx:6,ry:6;
    classDef runtime fill:#4B5563,stroke:#374151,stroke-width:1px,color:#F3F4F6,stroke-dasharray: 4 4;

    %% --- 1. User Interaction (用户交互与接口层) ---
    subgraph UserInteraction ["👤 User & Interface Layer"]
        direction TB
        User1(["👨‍💻 Developer (CLI)"])
        User2(["🤖 AI Agent (Skill)"])
        Skill_Guard["🛡️ Skill Guard Script<br/>(coderecall-search.mjs · 30s Timeout + Fallback)"]:::entry
        CLI_Entry["🖥️ CLI Entry<br/>(cac: index / search / model / doctor / tune)"]:::entry

        User1 --> CLI_Entry
        User2 --> Skill_Guard --> CLI_Entry
    end

    %% --- 2. Core Orchestration (核心流程编排) ---
    subgraph CoreOrchestration ["🧠 Core Orchestration"]
        direction TB
        IndexerController["⚙️ Indexer (Self-Healing)<br/>Hash Change Detection"]:::core
        SearchController["🔍 SearchService<br/>Retrieval Pipeline Manager"]:::core
    end

    CLI_Entry -->|"index / auto-index"| IndexerController
    CLI_Entry -->|"search"| SearchController

    %% --- 3. Indexing Pipeline (索引构建流水线) ---
    subgraph IndexingPipeline ["📥 Indexing Pipeline (Scanner & Chunking)"]
        direction TB
        Crawler["🕷️ Crawler<br/>(fdir, .gitignore aware)"]:::pipeline
        Filter["🛡️ Filter<br/>(Ext Whitelist, Patterns)"]:::pipeline
        Processor["⏱️ Processor<br/>(xxhash file diffing)"]:::pipeline
        
        Splitter["🔪 SemanticSplitter<br/>(AST Dual-Text, Gap-Aware)"]:::logic
        Runtimes["🧩 Language Runtimes<br/>(Builtin JS/Py/Go + 10 Optional Plugins)"]:::runtime
        
        Crawler --> Filter --> Processor --> Splitter
        Runtimes -.->|"Tree-Sitter Parsers"| Splitter
    end

    IndexerController ==>|"Start Scan"| Crawler
    Splitter ==>|"Yield Chunks"| IndexerController

    %% --- 4. Storage (本地数据存储层) ---
    subgraph DataStorage ["💾 Local Storage Layer"]
        direction TB
        LanceDB[("📊 VectorStore<br/>(LanceDB)<br/>Partitioned by ProjectId")]:::storage
        SQLite[("🗂️ Database<br/>(SQLite)<br/>FTS5 + Metadata")]:::storage
    end

    IndexerController ==>|"Upsert / Delete<br/>(Monotonic Updates)"| LanceDB & SQLite

    %% --- 5. Retrieval Pipeline (检索分析流水线) ---
    subgraph RetrievalPipeline ["📤 Retrieval Pipeline (Search & Pack)"]
        direction TB
        Recall["🎯 Dual Recall<br/>(Vector + SQLite FTS5 + PathRecall)"]:::pipeline
        RRF["⚖️ RRF Fusion<br/>(Reciprocal Rank Fusion)"]:::pipeline
        Reranker["🧠 Rerank & Smart TopK<br/>(Anchor, Floor, Delta Guard)"]:::logic
        
        Expander["🕸️ GraphExpander<br/>(Contextual Graph Expansion)"]:::logic
        E1["E1: Neighbors (Spatial)"]:::runtime
        E2["E2: Breadcrumb (Structure)"]:::runtime
        E3["E3: Imports (Dependency)"]:::runtime
        
        Packer["📦 ContextPacker<br/>(Token Budgeting & Merge)"]:::pipeline
        
        Recall --> RRF --> Reranker --> Expander --> Packer
        Expander -.-> E1 & E2 & E3
    end

    SearchController ==>|"Query"| Recall
    Packer ==>|"Final Ranked Chunks"| SearchController
    LanceDB & SQLite ==>|"Vector / Text Search"| Recall
    SQLite ==>|"Reverse Lookup Definitions"| E3

    %% --- 6. Model Providers (三模式模型推理层) ---
    subgraph ModelProviders ["⚡ Flexible Model Providers (Embedding & Rerank)"]
        direction TB
        EmbedProvider["🔢 Embedding Provider<br/>(Cloud API / Local GPU MLX·llama.cpp / Built-in CPU ONNX)"]:::ext
        RerankProvider["🏆 Reranker Provider<br/>(Cloud API / Local GPU MLX·llama.cpp)"]:::ext
    end

    IndexerController -.->|"Embed chunks"| EmbedProvider
    Recall -.->|"Embed query"| EmbedProvider
    Reranker -.->|"Score (Query, Chunk)"| RerankProvider

    %% --- 布局对齐线 (不可见连线，用于强制上下瀑布流布局，避免左右铺开) ---
    CLI_Entry ~~~ IndexerController
    IndexerController ~~~ Crawler
    Splitter ~~~ LanceDB
    Packer ~~~ EmbedProvider
```

## 🔑 核心模块解析

### 1. **Scanner 智能增量扫描**
* 结合 `fdir` 和快速 `xxhash` 算法，在秒级对比文件的增、删、改。
* **自愈更新 (Self-healing)**：`Indexer` 使用“先插新后删旧”的单调更新策略，杜绝索引黑洞。
* **并发保护与合并触发**：写索引遵循“先项目文件锁（`withLock`）、后跨仓全局本地锁（`local-index.lock`，本机 CPU/回环地址默认开启）”的两级锁顺序；`coderecall index --coalesce` 在同仓已有存活索引进程时仅落盘 `index.pending` 并退出，由持锁者收尾补扫增量，避免后台 Git Hook 进程堆积。

### 2. **Semantic Splitter 语义分块**
* 基于 Tree-sitter 可插拔架构实现代码解析（主包内置 JS / Python / Go，另有 10 门默认可选语言插件随主包安装与惰性加载）。
* 创新的 **Dual-Text** 与 **Gap-Aware** 机制确保分块既保证语义完整，又不丢失中间状态。

### 3. **Smart TopK 截断控制**
位于 Rerank 层与扩展层之间，为抵御劣质 Chunk 刷屏提供了多重防线：
* **Anchor & Floor**: 设定双下限（下限基准 + 比率门槛）。
* **Delta Guard**: 避免最高分与后续分数的异常断层。
* **Safe Harbor / Hard Cap**: 提供安全港兜底以及最高 Token 总量熔断机制。

### 4. **GraphExpander 图扩展策略**
检索不仅限于单一切片，而是向外延伸出 3 个维度的附带上下文：
* `E1 邻居扩展`：代码物理位置上的相邻切片（上/下文）。
* `E2 面包屑补全`：逻辑前缀匹配补充（如类名/命名空间结构）。
* `E3 Import 依赖扩展`：跨文件的跨依赖定义解析。

### 5. **灵活模型推理与隐私边界**
* **云端 API**：支持 OpenAI 兼容 Embedding / Reranker 接口与多 Key 轮转（默认免费 `BAAI/bge-m3`，可进阶 `Qwen3` 系列获得更好代码检索效果）。
* **自建本地 GPU 服务**：支持 Apple Silicon MLX 与跨平台 `llama.cpp` 同时本地化 Embedding 与 Reranker，实现 100% 全本地不出网闭环（见 [自建本地 GPU 服务指南](developer/self-hosted-embedding.md)）。MLX 服务端内置有界优先级背压队列（小批量查询插队优先）、`429 Retry-After` 与断连止损，配合客户端超时/过载降速协同保护单机 GPU。
* **内置 CPU 模型兜底**：通过 `EMBEDDINGS_PROVIDER=local` 使用内置 ONNX CPU 模型；仅将 Embedding 留在本地，Reranker 仍需远程或自建服务。

> [!TIP]
> **日常排查与优化**
> 您可以使用 `coderecall doctor . --repair` 随时审计与自愈索引状态；或者使用 `coderecall tune <dataset>` 基于离线反馈数据自动调参，寻找最佳的 RRF/TopK 超参组合。
