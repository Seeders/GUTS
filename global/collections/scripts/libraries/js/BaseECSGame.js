// Import BaseSystem to ensure it's available before any systems are created
import BaseSystem from '../../systems/js/BaseSystem.js';

class BaseECSGame {
    constructor(app) {
        this.app = app;
        this._state = {};

        this.classes = [];
        this.systems = [];

        // Scene management
        this.sceneManager = null;

        // Service registry
        this._services = new GUTS.GameServices();


        // ============================================
        // HIGH-PERFORMANCE ECS STORAGE (10k+ entities)
        // ============================================

        // Maximum entities - pre-allocate for performance
        // Can be configured via game.json maxEntities (default 65536)
        const gameConfig = app?.collections?.configs?.game;
        this.MAX_ENTITIES = gameConfig?.maxEntities || 65536; // Power of 2 recommended for performance

        // Storage starts at MAX_ENTITIES and doubles when IDs run past it, up to MAX_ENTITY_LIMIT
        // (game.json maxEntityLimit). The typed arrays sit on resizable ArrayBuffers, so they grow
        // in place: arrays systems hold on to (getFieldArray) stay the live ones.
        this.MAX_ENTITY_LIMIT = gameConfig?.maxEntityLimit || (1 << 20);

        // Entity management with TypedArrays
        // entityAlive[i] = 1 if entity i exists, 0 if free slot
        this.entityAlive = this._entityArray(Uint8Array);
        // Component bitmask per entity (up to 32 component types with single Uint32)
        // For more components, we use multiple Uint32s
        // 256 component types max = 8 Uint32s per entity
        this.MASK_UINT32_COUNT = 8;
        this.entityComponentMask = this._entityArray(Uint32Array, this.MASK_UINT32_COUNT);
        this.entityGeneration = this._entityArray(Uint32Array);

        // Entity ID counter. IDs grow monotonically unless game.json entityIdReuse is set (see getEntityId)
        this.nextEntityId = 1; // Start at 1, reserve 0 as "no entity"

        // ID reuse (opt-in: game.json "entityIdReuse": true or { "quarantineTicks": n, "serverOnly": true }
        // (serverOnly: only the server reuses, e.g. a client whose IDs are its own). A destroyed
        // entity's ID goes into _freeIds and is handed out again once it has been free for
        // quarantineTicks (default 200: ten seconds at 20 TPS), oldest first, so peers that destroy
        // the same entities in the same order reuse the same IDs. entityGeneration[id] counts the
        // slot's destructions: code that keeps a reference across time can keep the generation too
        // and check isEntityCurrent(id, generation).
        const reuse = gameConfig?.entityIdReuse;
        this._idReuse = !!reuse;
        this._idReuseServerOnly = !!(reuse && typeof reuse === 'object' && reuse.serverOnly);
        this._idQuarantine = (reuse && typeof reuse === 'object' && reuse.quarantineTicks != null) ? reuse.quarantineTicks : 200;
        this._freeIds = [];        // [id, tick it was freed] pairs, oldest first
        this._freeHead = 0;        // _freeIds before this index are already reused
        this._idClockBase = 0;     // tickCount resets (resetCurrentTime) add to this: _idNow() never goes back
        this.entityCount = 0;

        // Component type registry - maps component name to numeric ID (0-63)
        this._componentTypeId = new Map(); // componentName -> typeId
        this._componentTypeNames = []; // typeId -> componentName
        this._nextComponentTypeId = 0;

        // SoA (Structure of Arrays) storage for numeric components
        // Each numeric field gets its own Float32Array for cache-friendly iteration
        this._numericArrays = new Map(); // "componentType.field.path" -> Float32Array
        // The same arrays by component, then field path: found without building the key string
        // on every read (field reads are the engine's hottest path). Arrays are only ever added,
        // never replaced (they grow in place), so a reference once found stays good.
        this._fieldArrays = new Map(); // componentType -> Map(fieldPath -> Float32Array)

        // Track which components are numeric-only (use TypedArrays)
        // Maps componentId -> { fields: ['field1', 'nested.field2'], isNumeric: true }
        this._numericComponentInfo = new Map();

        // Object storage for non-numeric/complex component data
        // Pre-allocated array of objects, indexed by entity ID
        this._objectComponents = new Map(); // componentType -> Array[MAX_ENTITIES]

        // Query cache for getEntitiesWith - stores reusable arrays to avoid allocations
        this._queryCache = new Map();

        // What getEntitiesWith last found per query, reused while none of the query's component
        // types gained or lost an entity since: _typeVersion[typeId] counts changes to that
        // type's bits, _queryEpoch counts wholesale changes (network sync, clearing everything).
        this._queryResults = new Map(); // queryKey -> { epoch, typeIds, versions, ids }
        this._typeVersion = new Uint32Array(256);
        this._queryEpoch = 0;

        // Delta sync tracking - stores last synced state for computing deltas
        this._lastSyncedState = null;

        // Client-only components - excluded from server sync to preserve client state
        // These components are managed locally and should not be overwritten by server
        this._clientOnlyComponents = new Set([
            'renderable',
            'animationState',
            // Singleton game state: synced via the existing curated flows
            // (BATTLE_END broadcast / syncWithServerState), never wholesale —
            // wholesale sync would double-apply and clobber client-local fields.
            'gameState',
            // Per-client deterministic sim data; syncing would fight the
            // correction-only entity sync and flood deltas at 20 TPS.
            'behaviorState'
        ]);

        // Proxy cache for getComponent - avoids creating new proxies every call
        // Map: componentType -> Map(entityId -> proxy)
        this._proxyCache = new Map();
        // Accessor property descriptors per component (and nested path), shared by every entity's view
        this._accessorDescs = new Map();

        // Pre-allocated result array for queries (avoids allocation in hot path)
        this._queryResultBuffer = new Uint32Array(this.MAX_ENTITIES);

        this.lastTime = 0;
        this.currentTime = 0;
        this.deltaTime = 0;
        this.tickCount = 0;

        // Fixed timestep for deterministic simulation (20 TPS = 0.05s per tick)
        this.FIXED_DELTA_TIME = 1/20;

        // The game's clocks, for systems to read instead of performance.now()/Date.now():
        //   now     simulation seconds (the tick clock: stops while paused, follows scale)
        //   dt      seconds per tick (fixed)
        //   tick    ticks run since the clock was last reset
        //   scale   ticks per real second, as a multiple of the tick rate: 0.5 slow motion,
        //           2 fast-forward, 0 frozen (the engine keeps calling onFrame()). The sim step stays dt.
        //   frameDt real seconds since the last onFrame() (capped at 0.1)
        //   alpha   0..1, how far real time has run from the last tick toward the next one:
        //           draw at lerp(previous, current, alpha) for motion as smooth as the display
        //   real    real seconds since the engine started (performance clock)
        this.time = { now: 0, dt: this.FIXED_DELTA_TIME, tick: 0, scale: 1, frameDt: 0, alpha: 1, real: 0 };

        this.isServer = false;
        // Performance monitoring
        if (typeof GUTS !== 'undefined' && typeof GUTS.PerformanceMonitor !== 'undefined') {
            this.performanceMonitor = new GUTS.PerformanceMonitor();
        }

        // Call logging for debugging
        if (typeof GUTS !== 'undefined' && typeof GUTS.CallLogger !== 'undefined') {
            this.callLogger = new GUTS.CallLogger();
        }

        // Global seeded random instance - can be reseeded for deterministic simulation
        if (typeof GUTS !== 'undefined' && typeof GUTS.SeededRandom !== 'undefined') {
            this.rng = new GUTS.SeededRandom(Date.now());
        }

        // Initialize component type registry with common components
        this._initComponentTypes();
    }

    /**
     * A per-entity typed array (perEntity values each) that can grow with the entity storage:
     * a length-tracking view of a resizable ArrayBuffer where the runtime has them, else fixed.
     */
    _entityArray(Ctor, perEntity = 1) {
        const bytes = Ctor.BYTES_PER_ELEMENT * perEntity;
        if (typeof ArrayBuffer.prototype.resize === 'function') {
            return new Ctor(new ArrayBuffer(this.MAX_ENTITIES * bytes, { maxByteLength: this.MAX_ENTITY_LIMIT * bytes }));
        }
        return new Ctor(this.MAX_ENTITIES * perEntity);
    }

    /**
     * Double the entity storage until `id` fits below the last slot (the gameState singleton's,
     * which moves to the new last slot). Every peer grows at the same entity count, so IDs stay
     * in step.
     */
    _growEntityStorage(id) {
        let size = this.MAX_ENTITIES;
        while (size - 1 <= id) size *= 2;
        if (size > this.MAX_ENTITY_LIMIT || typeof this.entityAlive.buffer.resize !== 'function') {
            throw new Error(`Maximum entity limit (${this.MAX_ENTITIES}) reached`);
        }
        const M = this.MASK_UINT32_COUNT;
        this.entityAlive.buffer.resize(size);
        this.entityComponentMask.buffer.resize(size * M * 4);
        this.entityGeneration.buffer.resize(size * 4);
        for (const arr of this._numericArrays.values()) arr.buffer.resize(size * 4);

        // the singleton moves from the old last slot to the new one
        const from = this.gameStateEntityId, to = size - 1;
        this.MAX_ENTITIES = size;
        if (from != null && this.entityAlive[from]) {
            this.entityAlive[to] = 1;
            this.entityComponentMask.copyWithin(to * M, from * M, (from + 1) * M);
            for (const arr of this._numericArrays.values()) arr[to] = arr[from];
            for (const storage of this._objectComponents.values()) {
                if (storage[from] !== undefined) { storage[to] = storage[from]; storage[from] = undefined; }
            }
            for (const cache of this._proxyCache.values()) cache.delete(from);
            this.entityAlive[from] = 0;
            this.entityComponentMask.fill(0, from * M, (from + 1) * M);
            this.gameStateEntityId = to;
        }
        this._queryEpoch++;
    }

    /**
     * Pre-register common component types and allocate their storage
     */
    _initComponentTypes() {

        const collections = this.getCollections();
        this.componentGenerator = new GUTS.ComponentGenerator(collections.components, collections);

        // Pre-register all component types in alphabetical order for deterministic type IDs
        // This ensures server and client have identical type ID mappings
        const componentNames = Object.keys(collections.components).sort();
        for (const componentName of componentNames) {
            this._getComponentTypeId(componentName);
        }
    }

    /**
     * Get or create a numeric component type ID
     */
    _getComponentTypeId(componentType) {
        let typeId = this._componentTypeId.get(componentType);
        if (typeId === undefined) {

            typeId = this._nextComponentTypeId++;
            this._componentTypeId.set(componentType, typeId);
            this._componentTypeNames[typeId] = componentType;
        }
        return typeId;
    }

    /**
     * Set component bit in entity's bitmask
     * Supports up to 256 component types (8 Uint32s per entity)
     */
    _setComponentBit(entityId, componentTypeId) {
        const wordIndex = Math.floor(componentTypeId / 32);
        const maskIndex = entityId * this.MASK_UINT32_COUNT + wordIndex;
        const bit = componentTypeId % 32;
        this.entityComponentMask[maskIndex] |= (1 << bit);
        this._typeVersion[componentTypeId]++;
    }

    /**
     * Clear component bit in entity's bitmask
     * Supports up to 256 component types (8 Uint32s per entity)
     */
    _clearComponentBit(entityId, componentTypeId) {
        const wordIndex = Math.floor(componentTypeId / 32);
        const maskIndex = entityId * this.MASK_UINT32_COUNT + wordIndex;
        const bit = componentTypeId % 32;
        this.entityComponentMask[maskIndex] &= ~(1 << bit);
        this._typeVersion[componentTypeId]++;
    }

    /** Count a change for every component type set in an entity's mask (before it's cleared). */
    _touchMaskTypes(maskBase) {
        for (let w = 0; w < this.MASK_UINT32_COUNT; w++) {
            let bits = this.entityComponentMask[maskBase + w];
            while (bits) {
                const low = bits & -bits;
                this._typeVersion[w * 32 + (31 - Math.clz32(low))]++;
                bits ^= low;
            }
        }
    }

    /**
     * Check if entity has component via bitmask
     * Supports up to 256 component types (8 Uint32s per entity)
     */
    _hasComponentBit(entityId, componentTypeId) {
        const wordIndex = Math.floor(componentTypeId / 32);
        const maskIndex = entityId * this.MASK_UINT32_COUNT + wordIndex;
        const bit = componentTypeId % 32;
        return (this.entityComponentMask[maskIndex] & (1 << bit)) !== 0;
    }

    /**
     * Get or create Float32Array for a numeric field
     */
    _getNumericArray(key) {
        let arr = this._numericArrays.get(key);
        if (!arr) {
            arr = this._entityArray(Float32Array);
            this._numericArrays.set(key, arr);
        }
        return arr;
    }

    /**
     * Get or create object storage array for a component type
     */
    _getObjectStorage(componentType) {
        let storage = this._objectComponents.get(componentType);
        if (!storage) {
            storage = new Array(this.MAX_ENTITIES);
            this._objectComponents.set(componentType, storage);
        }
        return storage;
    }

    /**
     * Analyze a component schema to determine if it's all-numeric
     * Returns { isNumeric: true, fields: ['field1', 'nested.field2'] } or { isNumeric: false }
     * Numbers, booleans (stored as 0/1), enum strings, and arrays of enum values (bitmasks) are all considered numeric.
     * @param {Object} schema - The component schema
     * @param {Object|null} enumMap - The enum map if this component has enums
     * @param {string} prefix - Path prefix for nested fields
     */
    _analyzeComponentSchema(schema, enumMap = null, prefix = '') {
        const fields = [];
        let isNumeric = true;

        for (const key in schema) {
            const value = schema[key];
            const fieldPath = prefix ? `${prefix}.${key}` : key;

            if (typeof value === 'number') {
                fields.push(fieldPath);
            } else if (typeof value === 'boolean') {
                // Booleans stored as 0/1 in TypedArrays
                fields.push(fieldPath);
            } else if (value === null) {
                // null fields stored as -Infinity in TypedArrays
                fields.push(fieldPath);
            } else if (typeof value === 'string' && enumMap && enumMap.toIndex.hasOwnProperty(value)) {
                // String that will be converted to enum index - treat as numeric
                fields.push(fieldPath);
            } else if (Array.isArray(value) && enumMap) {
                // Arrays of enum values will be converted to bitmask - treat as numeric
                // Check if array contains enum values or "all"
                const isEnumArray = value.every(item =>
                    item === 'all' || enumMap.toIndex.hasOwnProperty(item)
                );
                if (isEnumArray) {
                    fields.push(fieldPath);
                } else {
                    isNumeric = false;
                    break;
                }
            } else if (value && typeof value === 'object' && !Array.isArray(value)) {
                // Recursively check nested objects
                const nested = this._analyzeComponentSchema(value, enumMap, fieldPath);
                if (nested.isNumeric) {
                    fields.push(...nested.fields);
                } else {
                    isNumeric = false;
                    break;
                }
            } else {
                // String (non-enum), non-enum array, null, etc. - not purely numeric
                isNumeric = false;
                break;
            }
        }

        return { isNumeric, fields };
    }

    /**
     * Register a component type and set up storage (TypedArrays for numeric, object array otherwise)
     * Called when a component is first added
     */
    _setupComponentStorage(componentId, schema, enumMap = null) {
        if (this._numericComponentInfo.has(componentId)) {
            return; // Already set up
        }

        const analysis = this._analyzeComponentSchema(schema, enumMap);
        // Cache both schemas for getComponent:
        // - schema: expanded schema (used for TypedArray field enumeration)
        // - originalSchema: preserves $fixedArray directives for array proxy creation
        analysis.schema = schema;
        analysis.originalSchema = this.componentGenerator.getOriginalSchema(componentId);
        this._numericComponentInfo.set(componentId, analysis);

        if (analysis.isNumeric) {
            // Create TypedArrays for each field
            for (const fieldPath of analysis.fields) {
                const key = `${componentId}.${fieldPath}`;
                this._getNumericArray(key);
            }
        }
    }

    /**
     * Set a value in a numeric component's TypedArray storage
     * Note: Caller should use _toStorageValue() if passing user-provided values
     */
    _setNumericField(componentId, entityId, fieldPath, value) {
        const arr = this._fieldArray(componentId, fieldPath);
        if (arr) {
            arr[entityId] = value;
        }
    }

    /** A numeric field's storage array (undefined until the field has storage). */
    _fieldArray(componentId, fieldPath) {
        let byField = this._fieldArrays.get(componentId);
        if (!byField) this._fieldArrays.set(componentId, byField = new Map());
        let arr = byField.get(fieldPath);
        if (arr === undefined) {
            arr = this._numericArrays.get(`${componentId}.${fieldPath}`);
            if (arr) byField.set(fieldPath, arr);
        }
        return arr;
    }

    /**
     * Get a value from a numeric component's TypedArray storage (internal)
     * Converts -Infinity (null sentinel) back to null for API consumers
     */
    _getNumericField(componentId, entityId, fieldPath) {
        const arr = this._fieldArray(componentId, fieldPath);
        if (!arr) return undefined;
        return this._fromStorageValue(arr[entityId]);
    }

    /**
     * Get raw value from TypedArray storage without null conversion (for internal use)
     */
    _getRawNumericField(componentId, entityId, fieldPath) {
        const arr = this._fieldArray(componentId, fieldPath);
        return arr ? arr[entityId] : undefined;
    }

    /**
     * Direct field read - bypasses proxy for maximum performance in hot paths
     * Use for tight loops where proxy overhead matters (collision, pathfinding)
     * @param {number} entityId - Entity ID
     * @param {string} componentType - Component name (e.g., 'transform')
     * @param {string} fieldPath - Dot-separated path (e.g., 'position.x')
     * @returns {number|null} - Raw value, or null if field was null
     * @example
     * // Instead of: game.getComponent(id, 'transform').position.x
     * const x = game.getField(id, 'transform', 'position.x');
     */
    getField(entityId, componentType, fieldPath) {
        return this._getNumericField(componentType, entityId, fieldPath);
    }

    /**
     * Direct field write - bypasses proxy for maximum performance in hot paths
     * @param {number} entityId - Entity ID
     * @param {string} componentType - Component name (e.g., 'transform')
     * @param {string} fieldPath - Dot-separated path (e.g., 'position.x')
     * @param {number|null} value - Value to set
     * @example
     * // Instead of: game.getComponent(id, 'transform').position.x = 100
     * game.setField(id, 'transform', 'position.x', 100);
     */
    setField(entityId, componentType, fieldPath, value) {
        this._setNumericField(componentType, entityId, fieldPath, this._toStorageValue(value));
    }

    /**
     * Get direct references to TypedArrays for a component's fields.
     * Use this for maximum performance in tight loops - avoids all proxy/function overhead.
     *
     * @param {string} componentType - Component name (e.g., 'transform')
     * @param {string[]} fieldPaths - Array of field paths (e.g., ['position.x', 'position.y', 'position.z'])
     * @returns {Object} Map of fieldPath -> Float32Array (or undefined if not found)
     * @example
     * // Get direct array access for transform position fields
     * const arrays = game.getFieldArrays('transform', ['position.x', 'position.y', 'position.z']);
     * // Now access directly: arrays['position.x'][entityId]
     * for (const entityId of entities) {
     *     const x = arrays['position.x'][entityId];
     *     const y = arrays['position.y'][entityId];
     *     const z = arrays['position.z'][entityId];
     * }
     */
    getFieldArrays(componentType, fieldPaths) {
        const result = {};
        for (const fieldPath of fieldPaths) {
            const key = `${componentType}.${fieldPath}`;
            result[fieldPath] = this._numericArrays.get(key);
        }
        return result;
    }

    /**
     * Get a single TypedArray for direct field access.
     * Use in hot loops where you need to read/write many entities.
     *
     * @param {string} componentType - Component name
     * @param {string} fieldPath - Field path (e.g., 'position.x')
     * @returns {Float32Array|undefined} Direct array reference
     * @example
     * const posX = game.getFieldArray('transform', 'position.x');
     * const posZ = game.getFieldArray('transform', 'position.z');
     * for (const id of nearbyUnits) {
     *     const dx = myX - posX[id];
     *     const dz = myZ - posZ[id];
     * }
     */
    getFieldArray(componentType, fieldPath) {
        const key = `${componentType}.${fieldPath}`;
        return this._numericArrays.get(key);
    }

    /**
     * Read multiple fields from a component in one call - more efficient than multiple getField calls.
     * Returns plain values (not a proxy), so it's a snapshot that won't track changes.
     *
     * @param {number} entityId - Entity ID
     * @param {string} componentType - Component name
     * @param {string[]} fieldPaths - Array of field paths to read
     * @returns {Object} Map of fieldPath -> value
     * @example
     * const { 'position.x': x, 'position.z': z } = game.getFieldValues(id, 'transform', ['position.x', 'position.z']);
     *
     * (This was getFields, but the later getFields(componentType, ...fieldPaths) below
     * shadowed it, so it was never reachable under that name.)
     */
    getFieldValues(entityId, componentType, fieldPaths) {
        const result = {};
        for (const fieldPath of fieldPaths) {
            result[fieldPath] = this._getNumericField(componentType, entityId, fieldPath);
        }
        return result;
    }

    /**
     * Write multiple fields to a component in one call.
     *
     * @param {number} entityId - Entity ID
     * @param {string} componentType - Component name
     * @param {Object} fieldValues - Map of fieldPath -> value
     * @example
     * game.setFields(id, 'velocity', { vx: 10, vy: 0, vz: 5 });
     */
    setFields(entityId, componentType, fieldValues) {
        for (const fieldPath in fieldValues) {
            this._setNumericField(componentType, entityId, fieldPath, this._toStorageValue(fieldValues[fieldPath]));
        }
    }

    /**
     * Check if a field value represents null/unset
     * @param {number} value - Value from getField or direct TypedArray read
     * @returns {boolean} - True if value represents null
     */
    isNull(value) {
        return value === -Infinity || value === null;
    }

    // ============================================
    // NULL SENTINEL CONVERSION UTILITIES
    // ============================================
    // TypedArrays can't store null, so we use -Infinity as a sentinel value.
    // These methods provide consistent conversion at all boundaries:
    //   - _toStorageValue / _fromStorageValue: for TypedArray read/write
    //   - _toSyncValue / _fromSyncValue: for JSON serialization (sync)
    // ============================================

    /**
     * Convert API value to TypedArray storage format
     * null -> -Infinity (null sentinel), other values pass through
     */
    _toStorageValue(value) {
        return value === null ? -Infinity : value;
    }

    /**
     * Convert TypedArray storage value to API format
     * -Infinity (null sentinel) -> null, other values pass through
     */
    _fromStorageValue(value) {
        return value === -Infinity ? null : value;
    }

    /**
     * Convert TypedArray storage value to JSON-safe format for sync
     * -Infinity (null sentinel) -> null (JSON null), other values pass through
     * Note: This is the same as _fromStorageValue since JSON uses null
     */
    _toSyncValue(value) {
        return value === -Infinity ? null : value;
    }

    /**
     * Convert JSON sync value back to TypedArray storage format
     * null (JSON null) -> -Infinity (null sentinel), other values pass through
     * Note: This is the same as _toStorageValue since JSON uses null
     */
    _fromSyncValue(value) {
        return value === null ? -Infinity : value;
    }

    /**
     * Write component data to TypedArrays (for numeric components)
     * Handles numbers, booleans (as 0/1), and enum values (already converted to indices)
     */
    _writeNumericComponent(componentId, entityId, data, schema, prefix = '') {
        for (const key in schema) {
            const fieldPath = prefix ? `${prefix}.${key}` : key;
            const schemaValue = schema[key];
            let dataValue = prefix
                ? this._getNestedValue(data, fieldPath)
                : data[key];

            if (typeof schemaValue === 'number' || typeof schemaValue === 'boolean' || typeof schemaValue === 'string') {
                // Convert booleans to 0/1 for storage
                if (typeof dataValue === 'boolean') {
                    dataValue = dataValue ? 1 : 0;
                }
                // Use default from schema if data value is undefined
                if (dataValue === undefined) {
                    dataValue = typeof schemaValue === 'boolean' ? (schemaValue ? 1 : 0) : schemaValue;
                }
                this._setNumericField(componentId, entityId, fieldPath, dataValue);
            } else if (schemaValue === null) {
                // null schema fields: use null sentinel as default
                if (dataValue === undefined) {
                    dataValue = null;
                }
                this._setNumericField(componentId, entityId, fieldPath, this._toStorageValue(dataValue));
            } else if (schemaValue && typeof schemaValue === 'object' && !Array.isArray(schemaValue)) {
                this._writeNumericComponent(componentId, entityId, data, schemaValue, fieldPath);
            }
        }
    }

    /**
     * Read component data from TypedArrays and return as proxy object
     * Proxy reads/writes directly from TypedArrays on every access (no stale data)
     * Proxies are cached per entity+component to avoid GC churn
     */
    _readNumericComponent(componentId, entityId, schema, prefix = '') {
        // For top-level calls (no prefix), check proxy cache first
        if (!prefix) {
            let componentCache = this._proxyCache.get(componentId);
            if (!componentCache) {
                componentCache = new Map();
                this._proxyCache.set(componentId, componentCache);
            }
            const cached = componentCache.get(entityId);
            if (cached) {
                return cached;
            }
            // Create and cache the proxy
            const proxy = this._createComponentProxy(componentId, entityId, schema, '');
            componentCache.set(entityId, proxy);
            return proxy;
        }
        // Nested objects (with prefix) still create proxies but aren't cached separately
        return this._createComponentProxy(componentId, entityId, schema, prefix);
    }

    /**
     * A live view of one entity's numeric component: reads and writes go straight to the
     * TypedArrays. Each field is an own enumerable accessor (shared descriptors per component, see
     * _accessorDescriptors), so the view spreads ({...comp}), enumerates (Object.keys) and
     * serialises (toJSON) like a plain object while V8 can optimise its getters, unlike a Proxy's
     * traps. The shape is fixed: assigning a field the schema doesn't have throws in strict code.
     */
    _createComponentProxy(componentId, entityId, schema, prefix) {
        const view = {};
        Object.defineProperty(view, '_e', { value: entityId });     // the entity (not enumerable)
        Object.defineProperty(view, '_n', { value: {} });           // nested views, made on first use
        Object.defineProperties(view, this._accessorDescriptors(componentId, schema, prefix));
        Object.preventExtensions(view);
        return view;
    }

    /** The accessor descriptors for a component's fields at `prefix` (built once, shared by every entity). */
    _accessorDescriptors(componentId, schema, prefix) {
        const cacheKey = prefix ? `${componentId}|${prefix}` : componentId;
        let descs = this._accessorDescs.get(cacheKey);
        if (descs) return descs;
        const game = this;
        descs = {};
        const keys = [];
        for (const key in schema) {
            keys.push(key);
            const schemaValue = schema[key];
            const info = {
                fieldPath: prefix ? `${prefix}.${key}` : key,
                type: schemaValue === null ? 'null' :
                      typeof schemaValue === 'boolean' ? 'boolean' :
                      (typeof schemaValue === 'number' || typeof schemaValue === 'string') ? 'number' :
                      (schemaValue && schemaValue.$fixedArray) ? 'fixedArray' :
                      (schemaValue && schemaValue.$bitmask) ? 'bitmask' :
                      (schemaValue && schemaValue.$enum) ? 'enum' :
                      (schemaValue && typeof schemaValue === 'object') ? 'nested' : 'unknown',
                schemaValue
            };
            const { fieldPath, type } = info;
            let arr = null;         // the field's array, found on first use (same for every entity)
            const array = () => arr || (arr = game._fieldArray(componentId, fieldPath));
            if (type === 'number' || type === 'enum' || type === 'null') {
                descs[key] = {
                    get() { const a = array(); return a ? game._fromStorageValue(a[this._e]) : undefined; },
                    set(value) { const a = array(); if (a) a[this._e] = type === 'null' ? game._toStorageValue(value) : value; },
                    enumerable: true
                };
            } else if (type === 'boolean') {
                descs[key] = {
                    get() { const a = array(); return (a ? game._fromStorageValue(a[this._e]) : undefined) !== 0; },
                    set(value) { const a = array(); if (a) a[this._e] = value ? 1 : 0; },
                    enumerable: true
                };
            } else if (type === 'fixedArray' || type === 'bitmask' || type === 'nested') {
                descs[key] = {
                    get() { const n = this._n; return n[key] || (n[key] = game._createNestedProxy(componentId, this._e, key, info, prefix)); },
                    enumerable: true
                };
            } else {
                descs[key] = { get() { return undefined; }, enumerable: true };
            }
        }
        descs.toJSON = {
            value: function () {
                const result = {};
                for (const key of keys) {
                    const v = this[key];
                    result[key] = v && typeof v === 'object' && v.toJSON ? v.toJSON() : v;
                }
                return result;
            }
        };
        this._accessorDescs.set(cacheKey, descs);
        return descs;
    }

    /**
     * Create nested proxy for fixedArray, bitmask, or nested object
     */
    _createNestedProxy(componentId, entityId, key, info, prefix) {
        if (info.type === 'fixedArray') {
            return this._createFixedArrayProxy(componentId, entityId, key, info.schemaValue.$fixedArray, prefix);
        } else if (info.type === 'bitmask') {
            return this._createBitmaskProxy(componentId, entityId, key, info.schemaValue.$bitmask, prefix);
        } else if (info.type === 'nested') {
            return this._createComponentProxy(componentId, entityId, info.schemaValue, info.fieldPath);
        }
        return undefined;
    }

    /**
     * A live array-like view of a $fixedArray field: view[i] for i < length, length, toJSON.
     * Like component views, indices are own enumerable accessors over the TypedArrays (shared
     * descriptors per field), so the view enumerates and spreads like before without a Proxy.
     * Simple arrays (baseName0, baseName1, ...) read and write numbers; multi-field arrays
     * (baseName_field0, ...) give a live element view per index ({ field: value }), cached, whose
     * fields read and write the TypedArrays; assigning an object to view[i] writes the fields it has.
     */
    _createFixedArrayProxy(componentId, entityId, baseName, config, prefix = '') {
        const fieldPrefix = prefix ? `${prefix}.${baseName}` : baseName;
        const view = {};
        Object.defineProperty(view, '_e', { value: entityId });
        Object.defineProperty(view, '_els', { value: [] });            // element views (multi-field), made on first use
        Object.defineProperties(view, this._fixedArrayDescriptors(componentId, fieldPrefix, config));
        Object.preventExtensions(view);
        return view;
    }

    _fixedArrayDescriptors(componentId, fieldPrefix, config) {
        const cacheKey = `${componentId}|[]${fieldPrefix}`;
        let descs = this._accessorDescs.get(cacheKey);
        if (descs) return descs;
        const game = this;
        // Support both static size and dynamic sizeFrom (enum-based)
        let size = config.size || 0;
        if (config.sizeFrom) {
            const enumMap = this.componentGenerator.getEnumMap(config.sizeFrom);
            size = enumMap?.toValue?.length || 0;
        }
        const fields = Array.isArray(config.fields) ? config.fields : null;
        // the TypedArray for a stored field path, found on first use
        const arrays = new Map();
        const arrayOf = (path) => {
            let a = arrays.get(path);
            if (a === undefined) { a = game._fieldArray(componentId, path); if (a) arrays.set(path, a); }
            return a;
        };
        const read = (path, e) => { const a = arrayOf(path); return a ? game._fromStorageValue(a[e]) : undefined; };
        const write = (path, e, v) => { const a = arrayOf(path); if (a) a[e] = game._toStorageValue(v); };

        descs = { length: { value: size } };
        if (fields) {
            // one element view per index: its fields read/write `${fieldPrefix}_${field}${i}`
            const elementDescs = [];
            for (let i = 0; i < size; i++) {
                const d = {};
                for (const field of fields) {
                    const path = `${fieldPrefix}_${field}${i}`;
                    d[field] = { get() { return read(path, this._e); }, set(v) { write(path, this._e, v); }, enumerable: true };
                }
                elementDescs.push(d);
            }
            const element = (view, i) => {
                let el = view._els[i];
                if (!el) {
                    el = {};
                    Object.defineProperty(el, '_e', { value: view._e });
                    Object.defineProperties(el, elementDescs[i]);
                    view._els[i] = el;
                }
                return el;
            };
            for (let i = 0; i < size; i++) {
                descs[i] = {
                    get() { return element(this, i); },
                    set(value) {
                        if (typeof value !== 'object' || value === null) throw new TypeError(`${fieldPrefix}[${i}] takes an object of { ${fields.join(', ')} }`);
                        for (const field of fields) if (value[field] !== undefined) write(`${fieldPrefix}_${field}${i}`, this._e, value[field]);
                    },
                    enumerable: true
                };
            }
            descs.toJSON = { value: function () {
                const out = [];
                for (let i = 0; i < size; i++) {
                    const el = {};
                    for (const field of fields) el[field] = read(`${fieldPrefix}_${field}${i}`, this._e);
                    out[i] = el;
                }
                return out;
            } };
        } else {
            for (let i = 0; i < size; i++) {
                const path = `${fieldPrefix}${i}`;
                descs[i] = { get() { return read(path, this._e); }, set(v) { write(path, this._e, v); }, enumerable: true };
            }
            descs.toJSON = { value: function () {
                const out = [];
                for (let i = 0; i < size; i++) out[i] = read(`${fieldPrefix}${i}`, this._e);
                return out;
            } };
        }
        this._accessorDescs.set(cacheKey, descs);
        return descs;
    }

    /**
     * Create a proxy for $bitmask fields
     * Bitmask is stored as individual 32-bit fields (baseName0, baseName1, etc.)
     * Returns a proxy object with helper methods: has(id), add(id), remove(id), toArray()
     * Also supports direct numeric operations for backwards compatibility
     */
    _createBitmaskProxy(componentId, entityId, baseName, config, prefix = '') {
        const game = this;
        let bitCount;
        let enumMap = null;

        if (config.sizeFrom) {
            enumMap = this.componentGenerator.getEnumMap(config.sizeFrom);
            bitCount = enumMap?.toValue?.length || 32;
        } else {
            bitCount = config.size || 32;
        }

        const fieldCount = Math.ceil(bitCount / 32);
        const fieldPrefix = prefix ? `${prefix}.${baseName}` : baseName;

        // Helper to get index from string ID or number
        const getIndex = (id) => {
            if (typeof id === 'number') return id;
            if (typeof id === 'string' && enumMap) {
                return enumMap.toIndex[id];
            }
            return undefined;
        };

        // Helper functions for reading/writing individual 32-bit fields
        const getFieldValue = (fieldIdx) => game._getNumericField(componentId, entityId, `${fieldPrefix}${fieldIdx}`) || 0;
        const setFieldValue = (fieldIdx, val) => game._setNumericField(componentId, entityId, `${fieldPrefix}${fieldIdx}`, val);

        // Create bitmask object with helper methods (works for both single and multi-field)
        return {
            // Check if bitmask has a specific bit set
            has(id) {
                const index = getIndex(id);
                if (index === undefined) return false;
                const fieldIdx = Math.floor(index / 32);
                const bitIdx = index % 32;
                return (getFieldValue(fieldIdx) & (1 << bitIdx)) !== 0;
            },

            // Add a bit to the bitmask
            add(id) {
                const index = getIndex(id);
                if (index === undefined) return false;
                const fieldIdx = Math.floor(index / 32);
                const bitIdx = index % 32;
                setFieldValue(fieldIdx, getFieldValue(fieldIdx) | (1 << bitIdx));
                return true;
            },

            // Remove a bit from the bitmask
            remove(id) {
                const index = getIndex(id);
                if (index === undefined) return false;
                const fieldIdx = Math.floor(index / 32);
                const bitIdx = index % 32;
                setFieldValue(fieldIdx, getFieldValue(fieldIdx) & ~(1 << bitIdx));
                return true;
            },

            // Toggle a bit in the bitmask
            toggle(id) {
                const index = getIndex(id);
                if (index === undefined) return false;
                const fieldIdx = Math.floor(index / 32);
                const bitIdx = index % 32;
                setFieldValue(fieldIdx, getFieldValue(fieldIdx) ^ (1 << bitIdx));
                return true;
            },

            // Get array of all set IDs (strings if enumMap exists, otherwise indices)
            toArray() {
                const result = [];
                for (let i = 0; i < bitCount; i++) {
                    const fieldIdx = Math.floor(i / 32);
                    const bitIdx = i % 32;
                    if ((getFieldValue(fieldIdx) & (1 << bitIdx)) !== 0) {
                        result.push(enumMap ? enumMap.toValue[i] : i);
                    }
                }
                return result;
            },

            // Clear all bits
            clear() {
                for (let i = 0; i < fieldCount; i++) {
                    setFieldValue(i, 0);
                }
            },

            // For JSON serialization - returns raw numeric value(s)
            toJSON() {
                if (fieldCount === 1) {
                    return getFieldValue(0);
                }
                const arr = [];
                for (let i = 0; i < fieldCount; i++) {
                    arr[i] = getFieldValue(i);
                }
                return arr;
            }
        };
    }

    /**
     * Get a nested value from an object using dot notation path
     */
    _getNestedValue(obj, path) {
        const parts = path.split('.');
        let current = obj;
        for (const part of parts) {
            if (current === undefined || current === null) return undefined;
            current = current[part];
        }
        return current;
    }

    // Service registry methods (delegated to GameServices)
    register(key, method) {
        this._services.register(key, method);
    }

    hasService(key) {
        return this._services.has(key);
    }

    getService(key) {
        if(!this._services.has(key)){
            console.warn(`[BaseECSGame] Service '${key}' not found. No system in this scene provides it (static services).`);
        }
        return this._services.get(key);
    }

    /**
     * The serviceDependencies of an instance that no registered service provides.
     * Calling one of these through instance.call does nothing and returns undefined.
     * @param {Object} instance - A system (or other configured class)
     * @returns {string[]}
     */
    getMissingServiceDependencies(instance) {
        const deps = instance?.constructor?.serviceDependencies || [];
        return deps.filter(name => !this._services.has(name));
    }

    /**
     * Cache service dependencies on a class instance for fast access
     * Used for systems, abilities, behavior nodes, and other configured classes
     * Uses lazy caching with getters to ensure services are available when first accessed
     * @param {Object} instance - The class instance to cache services on
     */
    getServiceDependencies(instance) {
        if (!instance) return;

        const ClassConstructor = instance.constructor;
        const deps = ClassConstructor.serviceDependencies;

        if (deps && deps.length > 0) {
            // Initialize call object if it doesn't exist
            if (!instance.call) {
                instance.call = {};
            }

            // Use lazy caching with getters so services are resolved when first accessed
            // This ensures all systems have registered their services before we try to access them.
            // A service that isn't registered yet is not cached: the getter hands back the
            // no-op and looks again next time, so a provider registered later is still found.
            for (const serviceName of deps) {
                const game = this;
                let cachedService = null;
                let cached = false;
                let warned = false;

                Object.defineProperty(instance.call, serviceName, {
                    get() {
                        if (cached) return cachedService;
                        if (game.hasService(serviceName)) {
                            cachedService = game.getService(serviceName);
                            cached = true;
                            return cachedService;
                        }
                        if (!warned) {
                            warned = true;
                            console.warn(`[BaseECSGame] ${ClassConstructor.name} called service '${serviceName}', which no system in this scene provides. The call does nothing.`);
                        }
                        return game._services.get(serviceName);
                    },
                    configurable: true,
                    enumerable: true
                });
            }
        }
    }

    call(key, ...args) {
        const result = this._services.call(key, ...args);
        if (this.callLogger) {
            this.callLogger.log(key, args, result, this.state.now);
        }
        return result;
    }

    listServices() {
        return this._services.listServices();
    }

    async init(isServer = false, config) {
        this.isServer = isServer;
        // game.input (GameInput): a game that lists the GameInput library gets one snapshot of
        // keyboard, mouse, touch and gamepad per tick, configured by game.json "input"
        if (!this.isServer && !this.input && typeof GUTS !== 'undefined' && GUTS.GameInput && typeof window !== 'undefined') {
            this.input = new GUTS.GameInput(this.getCollections?.()?.configs?.game?.input || {});
        }
        // window.GUTS_PLAY (GamePlay): a game that lists the GamePlay library can be frozen and played in exact
        // slices of ticks by a test script (see GamePlay)
        if (!this.isServer && typeof GUTS !== 'undefined' && GUTS.GamePlay && typeof window !== 'undefined') {
            this.play = new GUTS.GamePlay(this);
            window.GUTS_PLAY = this.play;
        }
        // game.steam (GameSteam): achievements, stats, Steam Cloud and rich presence in the desktop build;
        // does nothing in a browser (see GameSteam)
        if (!this.isServer && !this.steam && typeof GUTS !== 'undefined' && GUTS.GameSteam && typeof window !== 'undefined') {
            this.steam = new GUTS.GameSteam(this);
        }
        if(!this.isServer){
            document.addEventListener('keydown', (e) => {
                this.triggerEvent('onKeyDown', e.key);
            });
        }
        await this.loadGameScripts(config);
    }

    /**
     * game.state IS the singleton `gameState` component: the accessor keeps the
     * component slot pointed at the live object even when subclasses replace the
     * whole state (e.g. ECSGame's `new GUTS.GameState(collections)`).
     */
    get state() {
        // ECS storage is authoritative once the singleton entity exists;
        // _state is only the pre-init buffer (and is kept pointing at the
        // same object so either path yields the identical component).
        const storage = this._gameStateStorage;
        if (storage) {
            const s = storage[this.gameStateEntityId];
            if (s) return s;
        }
        return this._state;
    }
    set state(value) {
        this._state = value;
        if (this.gameStateEntityId && this.entityAlive[this.gameStateEntityId]) {
            const storage = this._gameStateStorage || this._objectComponents.get('gameState');
            if (storage) storage[this.gameStateEntityId] = value;
        }
    }

    /**
     * State fields that survive scene transitions. Everything else in the
     * gameState component is reset to its configs/state.json default when a
     * scene unloads — same lifecycle as every other ECS component.
     *
     * The base list covers engine/session plumbing; projects append flow
     * carriers of their own (e.g. campaign progress) via
     * configs.game.persistentStateFields.
     */
    static PERSISTENT_STATE_FIELDS = [
        'now',                   // game clock — resetCurrentTime owns resetting it
        'playerName',            // session identity
        'playerId',
        'onlinePlayers',         // set by matchmaking BEFORE the game scene loads
        'gameMode',              // chosen in menu scenes, read by the game scene
        'level',                 // set before scene switch; read during terrain load
        'gameSeed',              // deterministic RNG seed may be set pre-switch
        'isHeadlessSimulation',  // headless runners set this before switchScene
        'skirmishConfig',        // match config may be staged before the scene loads
        'lastGameResult'         // written at game end, shown after the switch
    ];

    /**
     * Deep-cloned defaults for the gameState component (configs/state.json).
     */
    _gameStateDefaults() {
        const defaults = this.getCollections?.()?.configs?.state;
        return defaults ? JSON.parse(JSON.stringify(defaults)) : {};
    }

    /**
     * Reset the gameState component for a scene change: persistent fields keep
     * their values, every other field is removed and re-seeded from
     * configs/state.json. Mutates IN PLACE so game.state, the ECS component
     * slot, and any captured references all stay the same object.
     */
    resetGameStateForSceneChange() {
        const s = this.state;
        if (!s) return;
        const persistent = new Set([
            ...(this.constructor.PERSISTENT_STATE_FIELDS || BaseECSGame.PERSISTENT_STATE_FIELDS),
            ...(this.gameConfig?.persistentStateFields || [])
        ]);
        for (const key of Object.keys(s)) {
            if (!persistent.has(key)) delete s[key];
        }
        const defaults = this._gameStateDefaults();
        for (const key of Object.keys(defaults)) {
            if (!(key in s)) s[key] = defaults[key];
        }
    }

    /**
     * Create the singleton game-state entity and register game.state as its
     * `gameState` component (same object — ECS owns it; game.state is an alias).
     *
     * Deliberately uses a RESERVED slot (MAX_ENTITIES - 1) instead of
     * createEntity(): allocating a normal ID would shift every subsequent
     * entity ID by one, which can reorder equidistant-target picks and break
     * seeded-simulation comparability. The reserved slot keeps all gameplay
     * entity IDs identical. (Consequence: the singleton is not returned by
     * getAllEntities(), which scans 1..nextEntityId — intentional.)
     */
    _ensureGameStateEntity() {
        const id = this.MAX_ENTITIES - 1;
        this.gameStateEntityId = id;
        if (!this.entityAlive[id]) {
            this.entityAlive[id] = 1;
            this._touchMaskTypes(id * this.MASK_UINT32_COUNT);
            this.entityComponentMask.fill(0, id * this.MASK_UINT32_COUNT, (id + 1) * this.MASK_UINT32_COUNT);
        }
        const typeId = this._getComponentTypeId('gameState');
        this._setComponentBit(id, typeId);
        const storage = this._getObjectStorage('gameState');
        storage[id] = this._state;
        this._gameStateStorage = storage;

        // Seed missing fields from configs/state.json so every game variant
        // (client, server, headless) starts from the same data-defined
        // defaults. Existing values win — the engine/subclass may have set
        // fields before this runs.
        const defaults = this._gameStateDefaults();
        for (const key of Object.keys(defaults)) {
            if (!(key in this._state)) this._state[key] = defaults[key];
        }
        return id;
    }

    async loadGameScripts(config, options = {}) {
        this.collections = this.getCollections();
        this.gameConfig = config ? config : (this.isServer ? this.collections.configs.server : this.collections.configs.game);
        // (client) draw once per displayed frame, not once per tick: see runFrame
        this.drawEachFrame = !this.isServer && !!this.gameConfig?.drawEachFrame;

        // Register game.state as the singleton gameState component (ECS-owned).
        this._ensureGameStateEntity();

        // Initialize SceneManager (handles lazy system instantiation)
        this.sceneManager = new GUTS.SceneManager(this);

        // Store available system types for lazy instantiation
        this.availableSystemTypes = this.gameConfig.systems || [];
        // Map to track instantiated systems by name
        this.systemsByName = new Map();

        // Load initial scene if configured (skip for editors that manage scene loading explicitly)
        if (!options.skipInitialScene) {
            await this.loadInitialScene();
        }
    }

    /**
     * Load the initial scene from game config
     * @returns {Promise<void>}
     */
    async loadInitialScene() {
        const initialScene = this.gameConfig.initialScene;
        if (initialScene && this.sceneManager) {
            await this.sceneManager.loadScene(initialScene);
        } else {
            console.warn('[BaseECSGame] No initialScene configured in game config');
        }
    }

    /**
     * Create a system instance
     * Systems are always created fresh - they are destroyed on scene unload
     * @param {string} systemName - The system class name
     * @returns {Object|null} The system instance or null if not available
     */
    createSystem(systemName) {
        // Check if this system type is available (skip check if no whitelist defined)
        if (this.availableSystemTypes.length > 0 && !this.availableSystemTypes.includes(systemName)) {
            const configName = this.isServer ? 'server.json' : 'game.json';
            console.error(`[BaseECSGame] System '${systemName}' is in the scene but not in ${configName} "systems", so it was not created. Add it there and rebuild.`);
            return null;
        }

        // Check if the class exists
        if (!GUTS[systemName]) {
            console.error(`[BaseECSGame] System class '${systemName}' not found in GUTS`);
            return null;
        }

        // Create the system
        const params = { canvas: this.canvas };
        const systemInst = new GUTS[systemName](this);
        systemInst.enabled = false;

        // Auto-register services from static services array
        const SystemClass = GUTS[systemName];
        if (SystemClass.services && Array.isArray(SystemClass.services)) {
           for (const serviceName of SystemClass.services) {
                if (typeof systemInst[serviceName] === 'function') {
                    this.register(serviceName, systemInst[serviceName].bind(systemInst));
                }
            }
        }


        if (systemInst.init) {
            systemInst.init(params);
        }

        // Add to tracking
        this.systems.push(systemInst);
        this.systemsByName.set(systemName, systemInst);

        return systemInst;
    }

    /**
     * Check if a system is available (defined in config)
     * @param {string} systemName - The system class name
     * @returns {boolean}
     */
    isSystemAvailable(systemName) {
        return this.availableSystemTypes.includes(systemName);
    }

    /**
     * Switch to a different scene
     * @param {string} sceneName - Name of the scene to load
     * @param {Object} [params] - Optional parameters to pass to the scene's systems via onSceneLoad
     * @returns {Promise<void>}
     */
    async switchScene(sceneName, params = null) {
        if (!this.sceneManager) return;

        // Called from a system's update() or render(): finish this tick first. Switching
        // now would unload the systems the update loop is still iterating. The switch runs
        // at the end of update(), and the returned promise resolves once it has loaded.
        // If several switches are asked for in one tick, the last one wins.
        if (this._inUpdate) {
            if (!this._pendingSceneSwitch) {
                let resolve, reject;
                const done = new Promise((res, rej) => { resolve = res; reject = rej; });
                this._pendingSceneSwitch = { done, resolve, reject };
            }
            Object.assign(this._pendingSceneSwitch, { sceneName, params });
            return this._pendingSceneSwitch.done;
        }

        await this.sceneManager.switchScene(sceneName, params);
    }

    /** Run a scene switch that was asked for during the last update(). */
    async _runPendingSceneSwitch() {
        const pending = this._pendingSceneSwitch;
        if (!pending) return;
        this._pendingSceneSwitch = null;
        try {
            await this.sceneManager.switchScene(pending.sceneName, pending.params);
            pending.resolve();
        } catch (error) {
            pending.reject(error);
        }
    }

    getEntityId() {
        // Fresh IDs by default, so a cached reference (lastAttacker, target, ...) can never
        // point at a different entity later. With entityIdReuse, an ID freed for longer than the
        // quarantine is handed out first (see the constructor). Storage grows as needed; the
        // last slot is the gameState singleton's.
        if (this._reusingIds()) {
            const id = this._takeFreeId();
            if (id) return id;
        }
        if (this.nextEntityId >= this.MAX_ENTITIES - 1) this._growEntityStorage(this.nextEntityId);
        return this.nextEntityId++;
    }

    /** The oldest freed ID out of quarantine (still dead), or 0 when there is none. */
    _takeFreeId() {
        const free = this._freeIds;
        while (this._freeHead < free.length) {
            const [id, freedAt] = free[this._freeHead];
            if (this._idNow() - freedAt < this._idQuarantine) return 0;
            this._freeHead++;
            if (this._freeHead > 1024 && this._freeHead * 2 > free.length) {     // drop the used front now and then
                free.splice(0, this._freeHead);
                this._freeHead = 0;
            }
            if (!this.entityAlive[id]) return id;      // (an explicit createEntity(id) may have taken it)
        }
        return 0;
    }

    /** Is ID reuse on here (serverOnly: on servers only; isServer is known once init has run)? */
    _reusingIds() {
        return this._idReuse && (!this._idReuseServerOnly || this.isServer);
    }

    /** Ticks since the game began, across tickCount resets (any loop that ticks advances it). */
    _idNow() {
        return this._idClockBase + this.tickCount;
    }

    /** How many times this ID's slot has been destroyed: keep it beside an ID held across time. */
    getEntityGeneration(entityId) {
        return this.entityGeneration[entityId];
    }

    /** Is `entityId` still the entity it was when its generation was `generation`? */
    isEntityCurrent(entityId, generation) {
        return !!this.entityAlive[entityId] && this.entityGeneration[entityId] === generation;
    }

    getCollections() {
        return this.app.getCollections();
    }

    async update(deltaTime) {
        if (!this.state.isPaused) {
            // Start performance frame tracking
            if (this.performanceMonitor) {
                this.performanceMonitor.startFrame();
            }

            // Use tick count based timing to avoid floating-point accumulation errors
            this.tickCount++;
            this.currentTime = BaseECSGame.clockAt(this.tickCount, deltaTime);

            // Only update if a reasonable amount of time has passed
            // const timeSinceLastUpdate = this.currentTime - this.lastTime;

            // // Skip update if more than 1 second has passed (tab was inactive)
            // if (timeSinceLastUpdate > 1000) {
            //     this.lastTime = this.currentTime; // Reset timer without updating
            //     return;
            // }
            this.state.now = this.currentTime;
            // Use deltaTime from Engine (which respects tickRate config)
            this.state.deltaTime = deltaTime;
            this.deltaTime = deltaTime;
            this.time.now = this.currentTime;
            this.time.dt = deltaTime;
            this.time.tick = this.tickCount;
            if (this.input) this.input.beginTick();

            this._inUpdate = true;
            // (client) a frame that takes too long is reported with where its time went: this.onHitch
            const _frame0 = this.isServer ? 0 : performance.now(), _times = this.isServer ? null : [];
            try {
                for (const system of this.systems) {
                    // Skip disabled systems
                    if (!system.enabled) continue;

                    const systemName = system.constructor.name;
                    const _s0 = _times ? performance.now() : 0;

                    // Start tracking this system
                    if (this.performanceMonitor) {
                        this.performanceMonitor.startSystem(systemName);
                    }

                    if (system.update) {
                        // Server: log a system whose update runs long (over SLOW_MS, default 300 ms)
                        const _t0 = this.isServer ? Date.now() : 0;
                        const pending = system.update();
                        if (pending && typeof pending.then === 'function') await pending;
                        if (this.isServer && Date.now() - _t0 > (+process.env.SLOW_MS || 300)) console.log('[slow] ' + systemName + ' ' + (Date.now() - _t0) + 'ms');
                    }

                    // End update tracking
                    if (this.performanceMonitor) {
                        this.performanceMonitor.endSystemUpdate(systemName);
                    }

                    if(system.render && !this.isServer){
                        // Start render tracking
                        if (this.performanceMonitor) {
                            this.performanceMonitor.startSystemRender(systemName);
                        }

                        const pending = system.render();
                        if (pending && typeof pending.then === 'function') await pending;

                        // End render tracking
                        if (this.performanceMonitor) {
                            this.performanceMonitor.endSystemRender(systemName);
                        }
                    } else if (this.performanceMonitor) {
                        // If no render, still need to end the system tracking
                        this.performanceMonitor.startSystemRender(systemName);
                        this.performanceMonitor.endSystemRender(systemName);
                    }
                    if (_times) { const d = performance.now() - _s0; if (d > 8) _times.push([systemName, Math.round(d)]); }
                }
                // (client) the picture, once, after every system has moved: drawFrame (WorldSystem's scene). Not on a
                // tick the engine is catching up with (drawThisTick false): only the frame's last tick is seen.
                // With configs.game.drawEachFrame the picture is drawn by runFrame instead, once per displayed frame.
                if (!this.isServer && !this.drawEachFrame && this.drawThisTick !== false) {
                    for (const system of this.systems) {
                        if (!system.enabled || !system.drawFrame) continue;
                        const _s0 = _times ? performance.now() : 0;
                        const pending = system.drawFrame();
                        if (pending && typeof pending.then === 'function') await pending;
                        if (_times) { const d = performance.now() - _s0; if (d > 8) _times.push([system.constructor.name, Math.round(d)]); }
                    }
                }
                if (_times) {
                    const end = performance.now(), work = end - _frame0, gap = this._frameEnd ? _frame0 - this._frameEnd : 0;
                    this._frameEnd = end;
                    if ((work > 120 || gap > 250) && this.onHitch) { try { this.onHitch({ work: Math.round(work), gap: Math.round(gap), systems: _times.sort((a, b) => b[1] - a[1]).slice(0, 8) }); } catch (e) { /* reporting must never break the loop */ } }
                }

                // Update performance overlay
                if (this.performanceMonitor) {
                    this.performanceMonitor.updateOverlay();
                }

                this.postUpdate();
            } finally {
                this._inUpdate = false;
            }
        }

        // A system asked for a scene change during this tick; it is safe to switch now.
        await this._runPendingSceneSwitch();
    }

    /**
     * The tick clock in seconds after `tick` ticks of `dt`. tick / hz where the tick rate is a
     * whole number of hertz: the nearest double to the true time, so 3 ticks at 20 Hz is exactly
     * 0.15 (what the old round-to-hundredths gave at 20 Hz) and 60 Hz steps evenly by 1/60
     * (rounding to hundredths made them 0.01 and 0.02 by turns).
     */
    static clockAt(tick, dt) {
        const hz = Math.round(1 / dt);
        return Math.abs(hz * dt - 1) < 1e-9 ? tick / hz : tick * dt;
    }

    /**
     * Once per displayed frame (client engine only), after the frame's ticks: each enabled
     * system's onFrame(frameDt, alpha). Draw here for smooth motion; never change game state here
     * (ticks decide it, frames only show it). Runs while paused and at time.scale 0.
     */
    runFrame(frameDt, alpha) {
        const t = this.time;
        t.frameDt = frameDt;
        t.alpha = alpha;
        t.real = performance.now() / 1000;
        if (this.input) this.input.beginFrame();
        for (let i = 0; i < this.systems.length; i++) {
            const system = this.systems[i];
            if (system.enabled && typeof system.onFrame === 'function') system.onFrame(frameDt, alpha);
        }
        // configs.game.drawEachFrame: the drawFrame hooks (WorldSystem's scene) run here, once per displayed
        // frame after every onFrame (RenderSystem's blended meshes, a camera placed for this frame), not per tick
        if (this.drawEachFrame) {
            for (let i = 0; i < this.systems.length; i++) {
                const system = this.systems[i];
                if (system.enabled && typeof system.drawFrame === 'function') system.drawFrame();
            }
        }
    }

    postUpdate() {
       // this.desyncDebugger?.displaySync(false);

        this.lastTime = this.currentTime;
    }

    createEntity(setId) {
        const id = setId !== undefined && setId !== null ? setId : this.getEntityId();
        if (id >= this.MAX_ENTITIES - 1) this._growEntityStorage(id);
        // Mark entity as alive
        this.entityAlive[id] = 1;
        // Clear component bitmask
        // Clear all mask words for this entity
        const maskBase = id * this.MASK_UINT32_COUNT;
        this._touchMaskTypes(maskBase);
        for (let w = 0; w < this.MASK_UINT32_COUNT; w++) {
            this.entityComponentMask[maskBase + w] = 0;
        }
        this.entityCount++;
        // When using a specific ID, ensure nextEntityId is always higher
        // This is critical for getEntitiesWith() which iterates up to nextEntityId
        if (id >= this.nextEntityId) {
            this.nextEntityId = id + 1;
        }
        return id;
    }

    destroyEntity(entityId) {
        if (!this.entityAlive[entityId]) return;

        // Notify systems
        for (let i = 0; i < this.systems.length; i++) {
            const system = this.systems[i];
            if (system.entityDestroyed) {
                system.entityDestroyed(entityId);
            }
        }

        // Clear component data from object storage
        for (const [componentType, storage] of this._objectComponents) {
            if (storage[entityId] !== undefined) {
                storage[entityId] = undefined;
            }
        }

        // Clear cached proxies for this entity
        for (const [, componentCache] of this._proxyCache) {
            componentCache.delete(entityId);
        }

        // Note: TypedArray numeric data doesn't need clearing -
        // the bitmask ensures it won't be read

        // Mark entity as dead (its ID is reused only with entityIdReuse, after quarantine)
        this.entityAlive[entityId] = 0;
        this.entityGeneration[entityId]++;
        if (this._reusingIds()) this._freeIds.push([entityId, this._idNow()]);
        // Clear all mask words for this entity
        const maskBase = entityId * this.MASK_UINT32_COUNT;
        this._touchMaskTypes(maskBase);
        for (let w = 0; w < this.MASK_UINT32_COUNT; w++) {
            this.entityComponentMask[maskBase + w] = 0;
        }
        this.entityCount--;

        // Invalidate query cache - entity was destroyed, cached query results are stale
        this._queryCache.clear();
    }

    hasEntity(entityId) {
        return this.entityAlive[entityId] === 1;
    }

    addComponent(entityId, componentId, data) {
        if (!this.entityAlive[entityId]) {
            throw new Error(`Entity ${entityId} does not exist`);
        }

        const componentMethods = this.getComponents();
        if (!componentMethods[componentId]) {
            console.warn(`[BaseECSGame] No component factory for '${componentId}'. Add it to the components collection.`);
        }

        // Use factory function if available, otherwise use data directly as fallback
        const componentData = componentMethods[componentId]
            ? componentMethods[componentId](data)
            : { ...data };

        // Get component type ID and set bitmask
        const typeId = this._getComponentTypeId(componentId);
        this._setComponentBit(entityId, typeId);

        // Set up storage on first encounter (analyzes schema for numeric optimization)
        const schema = this.getComponentSchema( componentId);
        const enumMap = this.getEnumMap(componentId);
        if (schema) {
            this._setupComponentStorage(componentId, schema, enumMap);
        }

        // Check if this is a numeric component (use TypedArrays) or object component
        const componentInfo = this._numericComponentInfo.get(componentId);
        if (componentInfo && componentInfo.isNumeric && schema) {
            // Store in TypedArrays
            this._writeNumericComponent(componentId, entityId, componentData, schema);
        } else {
            // Store in object storage (indexed by entity ID)
            const storage = this._getObjectStorage(componentId);
            storage[entityId] = componentData;
        }

        // Invalidate query cache - component was added, cached query results are stale
        this._queryCache.clear();
    }

    /**
     * OPTIMIZATION: Add multiple components at once with single cache invalidation
     * @param {*} entityId - Entity ID
     * @param {Object} componentsData - Object mapping componentId -> data
     */
    addComponents(entityId, componentsData) {
        if (!this.entityAlive[entityId]) {
            throw new Error(`Entity ${entityId} does not exist`);
        }

        const componentMethods = this.getComponents();

        for (const [componentId, data] of Object.entries(componentsData)) {
            // Use factory function if available, otherwise use data directly
            const componentData = componentMethods[componentId]
                ? componentMethods[componentId](data)
                : { ...data };

            // Get component type ID and set bitmask
            const typeId = this._getComponentTypeId(componentId);
            this._setComponentBit(entityId, typeId);

            // Set up storage on first encounter (analyzes schema for numeric optimization)
            const schema = this.getComponentSchema( componentId);
            const enumMap = this.getEnumMap(componentId);
            if (schema) {
                this._setupComponentStorage(componentId, schema, enumMap);
            }

            // Check if this is a numeric component (use TypedArrays) or object component
            const componentInfo = this._numericComponentInfo.get(componentId);
            if (componentInfo && componentInfo.isNumeric && schema) {
                // Store in TypedArrays
                this._writeNumericComponent(componentId, entityId, componentData, schema);
            } else {
                // Store in object storage
                const storage = this._getObjectStorage(componentId);
                storage[entityId] = componentData;
            }
        }

        // Single cache invalidation for all components
        this._queryCache.clear();
    }

    removeComponent(entityId, componentType) {
        if (!this.entityAlive[entityId]) return null;

        const component = this.getComponent(entityId, componentType);
        if (component === undefined) return null;

        // Clear bitmask
        const typeId = this._componentTypeId.get(componentType);
        if (typeId !== undefined) {
            this._clearComponentBit(entityId, typeId);
        }

        // Clear object storage
        const storage = this._objectComponents.get(componentType);
        if (storage) {
            storage[entityId] = undefined;
        }

        // Clear cached proxy for this entity+component
        const componentCache = this._proxyCache.get(componentType);
        if (componentCache) {
            componentCache.delete(entityId);
        }

        // Invalidate query cache - component was removed, cached query results are stale
        this._queryCache.clear();

        return component;
    }

    getComponent(entityId, componentType) {
        // Fast path: check bitmask first
        const typeId = this._componentTypeId.get(componentType);
        if (typeId === undefined) return undefined;
        if (!this._hasComponentBit(entityId, typeId)) return undefined;

        // Check if this is a numeric component (stored in TypedArrays)
        const componentInfo = this._numericComponentInfo.get(componentType);
        if (componentInfo && componentInfo.isNumeric && componentInfo.schema) {
            // Use original schema to preserve $fixedArray info for array proxy creation
            const schema = componentInfo.originalSchema || componentInfo.schema;
            return this._readNumericComponent(componentType, entityId, schema);
        }

        // Get from object storage
        const storage = this._objectComponents.get(componentType);
        return storage ? storage[entityId] : undefined;
    }

    /**
     * Serialize a component for network sync
     * Uses getComponent (which returns proxies with toJSON support)
     * Returns a plain object suitable for JSON serialization
     */
    serializeComponent(entityId, componentType) {
        const component = this.getComponent(entityId, componentType);
        if (!component) return null;
        // JSON.parse(JSON.stringify) converts proxy to plain object
        // The proxy's toJSON methods handle $fixedArray serialization
        return JSON.parse(JSON.stringify(component));
    }

    /**
     * Get ECS data for network sync
     * @param {boolean} fullSync - If true, sends full state and resets delta tracking.
     *                             If false, sends only changes since last sync.
     * Returns sparse format to minimize payload size
     * Format: {
     *   fullSync: boolean,  // true if this is a full state sync
     *   entityAlive: { entityId: 1, ... },  // sparse: only alive entities (or changed)
     *   entityDead: [entityId, ...],  // only in delta: entities that died since last sync
     *   entityComponentMask: { entityId: [w0, w1, w2, w3, w4, w5, w6, w7], ... },  // sparse: 8 Uint32s for 256 component types
     *   numericArrays: { key: { entityId: value, ... } },  // sparse: only non-zero/non-null values (or changed)
     *   objectComponents: { componentType: { entityId: data } },
     *   nextEntityId: number
     * }
     */
    getECSData(fullSync = true) {
        const maxEntity = this.nextEntityId;
        const lastState = this._lastSyncedState;

        // If fullSync or no previous state, send everything
        if (fullSync || !lastState) {
            const result = this._getFullECSData(maxEntity);
            result.fullSync = true;
            // Store current state for future delta calculations
            this._lastSyncedState = this._captureStateSnapshot(maxEntity);
            return result;
        }

        // Delta sync - only send what changed
        return this._getDeltaECSData(maxEntity, lastState);
    }

    /**
     * Get full ECS state (sparse format)
     */
    _getFullECSData(maxEntity) {
        const result = {
            nextEntityId: this.nextEntityId,
            ...(this._reusingIds() ? { idPool: { free: this._freeIds.slice(this._freeHead), clock: this._idNow() } } : {}),
            entityAlive: {},
            entityComponentMask: {},
            numericArrays: {},
            objectComponents: {}
        };

        // Sparse entityAlive - only include alive entities (value = 1)
        for (let i = 0; i < maxEntity; i++) {
            if (this.entityAlive[i] === 1) {
                result.entityAlive[i] = 1;
            }
        }

        // Sparse entityComponentMask - only include entities with components
        // Stored as array of 8 Uint32 values for 256 component types
        for (let i = 0; i < maxEntity; i++) {
            const maskBase = i * this.MASK_UINT32_COUNT;
            let hasAnyBit = false;
            for (let w = 0; w < this.MASK_UINT32_COUNT; w++) {
                if (this.entityComponentMask[maskBase + w] !== 0) {
                    hasAnyBit = true;
                    break;
                }
            }
            if (hasAnyBit) {
                const maskArray = [];
                for (let w = 0; w < this.MASK_UINT32_COUNT; w++) {
                    maskArray.push(this.entityComponentMask[maskBase + w]);
                }
                result.entityComponentMask[i] = maskArray;
            }
        }

        // Include numeric arrays in sparse format (only non-zero, non-null values)
        // ALSO include zeros that changed FROM non-zero (to ensure clients reset them)
        // Skip client-only components
        // IMPORTANT: Only include entities that are alive AND have the component bit set
        const lastState = this._lastSyncedState;
        for (const [key, arr] of this._numericArrays) {
            // key format is "componentType.fieldPath" - extract component type
            const componentType = key.split('.')[0];
            if (this._clientOnlyComponents.has(componentType)) {
                continue;  // Skip client-only components
            }

            // Get component type ID for bit checking
            const typeId = this._componentTypeId.get(componentType);

            const lastArr = lastState?.numericArrays?.get(key);
            const lastMaxEntity = lastState?.nextEntityId || 0;
            const sparse = {};
            for (let i = 0; i < maxEntity; i++) {
                // Skip if entity doesn't have this component (check bitmask)
                if (typeId !== undefined && !this._hasComponentBit(i, typeId)) continue;

                const val = arr[i];
                // Only check lastArr within its bounds
                const lastVal = (lastArr && i < lastMaxEntity) ? lastArr[i] : 0;
                // Include non-zero values
                // Also include zeros if they were previously non-zero (value changed to 0)
                if (val !== 0 || (lastVal !== 0 && val === 0)) {
                    sparse[i] = this._toSyncValue(val);
                }
            }
            // Only include if there are any values
            if (Object.keys(sparse).length > 0) {
                result.numericArrays[key] = sparse;
            }
        }

        // Include object components - skip client-only
        for (const [componentType, storage] of this._objectComponents) {
            if (this._clientOnlyComponents.has(componentType)) {
                continue;
            }

            const componentData = {};
            for (let i = 0; i < maxEntity; i++) {
                if (storage[i] !== undefined) {
                    componentData[i] = storage[i];
                }
            }
            if (Object.keys(componentData).length > 0) {
                result.objectComponents[componentType] = componentData;
            }
        }

        return result;
    }

    /**
     * Capture a snapshot of current state for delta comparison
     */
    _captureStateSnapshot(maxEntity) {
        const snapshot = {
            nextEntityId: this.nextEntityId,
            entityAlive: new Uint8Array(maxEntity),
            entityComponentMask: new Uint32Array(maxEntity * this.MASK_UINT32_COUNT),
            numericArrays: new Map(),
            objectComponents: new Map()
        };

        // Copy entityAlive
        snapshot.entityAlive.set(this.entityAlive.subarray(0, maxEntity));

        // Copy entityComponentMask
        snapshot.entityComponentMask.set(this.entityComponentMask.subarray(0, maxEntity * this.MASK_UINT32_COUNT));

        // Copy numeric arrays
        for (const [key, arr] of this._numericArrays) {
            snapshot.numericArrays.set(key, new Float32Array(arr.subarray(0, maxEntity)));
        }

        // Deep copy object components
        for (const [componentType, storage] of this._objectComponents) {
            const copy = new Array(maxEntity);
            for (let i = 0; i < maxEntity; i++) {
                if (storage[i] !== undefined) {
                    copy[i] = JSON.parse(JSON.stringify(storage[i]));
                }
            }
            snapshot.objectComponents.set(componentType, copy);
        }

        return snapshot;
    }

    /**
     * Get delta ECS data - only changes since last sync
     */
    _getDeltaECSData(maxEntity, lastState) {
        const result = {
            fullSync: false,
            nextEntityId: this.nextEntityId,
            entityAlive: {},
            entityDead: [],
            entityComponentMask: {},
            numericArrays: {},
            objectComponents: {}
        };

        const lastMaxEntity = lastState.nextEntityId;

        // Check entityAlive changes
        for (let i = 0; i < maxEntity; i++) {
            const current = this.entityAlive[i];
            const previous = i < lastMaxEntity ? lastState.entityAlive[i] : 0;

            if (current !== previous) {
                if (current === 1) {
                    result.entityAlive[i] = 1;  // Entity became alive
                } else {
                    result.entityDead.push(i);  // Entity died
                }
            }
        }

        // Check entityComponentMask changes (8 Uint32s per entity for 256 component types)
        for (let i = 0; i < maxEntity; i++) {
            const maskBase = i * this.MASK_UINT32_COUNT;
            const lastMaskBase = i * this.MASK_UINT32_COUNT;
            let hasChanged = false;

            for (let w = 0; w < this.MASK_UINT32_COUNT; w++) {
                const current = this.entityComponentMask[maskBase + w];
                const prev = (i < lastMaxEntity) ? lastState.entityComponentMask[lastMaskBase + w] : 0;
                if (current !== prev) {
                    hasChanged = true;
                    break;
                }
            }

            if (hasChanged) {
                const maskArray = [];
                for (let w = 0; w < this.MASK_UINT32_COUNT; w++) {
                    maskArray.push(this.entityComponentMask[maskBase + w]);
                }
                result.entityComponentMask[i] = maskArray;
            }
        }

        // Check numeric array changes - skip client-only components
        // IMPORTANT: Only include entities that are alive AND have the component bit set
        for (const [key, arr] of this._numericArrays) {
            const componentType = key.split('.')[0];
            if (this._clientOnlyComponents.has(componentType)) {
                continue;
            }

            // Get component type ID for bit checking
            const typeId = this._componentTypeId.get(componentType);

            const lastArr = lastState.numericArrays.get(key);
            const sparse = {};

            for (let i = 0; i < maxEntity; i++) {
                // Skip if entity doesn't have this component (check bitmask)
                if (typeId !== undefined && !this._hasComponentBit(i, typeId)) continue;

                const current = arr[i];
                const previous = (lastArr && i < lastMaxEntity) ? lastArr[i] : 0;

                if (current !== previous) {
                    // Include the new value (even if 0 or -Infinity, since it changed)
                    sparse[i] = this._toSyncValue(current);
                }
            }

            if (Object.keys(sparse).length > 0) {
                result.numericArrays[key] = sparse;
            }
        }

        // Check object component changes - skip client-only
        for (const [componentType, storage] of this._objectComponents) {
            if (this._clientOnlyComponents.has(componentType)) {
                continue;
            }

            const lastStorage = lastState.objectComponents.get(componentType);
            const componentData = {};

            for (let i = 0; i < maxEntity; i++) {
                const current = storage[i];
                const previous = lastStorage ? lastStorage[i] : undefined;

                // Check if changed (simple JSON comparison)
                const currentStr = current !== undefined ? JSON.stringify(current) : undefined;
                const previousStr = previous !== undefined ? JSON.stringify(previous) : undefined;

                if (currentStr !== previousStr) {
                    if (current !== undefined) {
                        componentData[i] = current;
                    } else {
                        // Mark as removed with null
                        componentData[i] = null;
                    }
                }
            }

            if (Object.keys(componentData).length > 0) {
                result.objectComponents[componentType] = componentData;
            }
        }

        // Remove empty arrays/objects from result
        if (result.entityDead.length === 0) delete result.entityDead;
        if (Object.keys(result.entityAlive).length === 0) delete result.entityAlive;
        if (Object.keys(result.entityComponentMask).length === 0) delete result.entityComponentMask;
        if (Object.keys(result.numericArrays).length === 0) delete result.numericArrays;
        if (Object.keys(result.objectComponents).length === 0) delete result.objectComponents;

        // Update snapshot for next delta
        this._lastSyncedState = this._captureStateSnapshot(maxEntity);

        return result;
    }

    /**
     * Reset delta tracking - call this when you want the next sync to be a full sync
     */
    resetSyncState() {
        this._lastSyncedState = null;
    }

    /**
     * Capture a checksum of the current ECS state for determinism validation.
     * Used to verify that client and server simulations are in sync.
     *
     * The checksum includes:
     * - All alive entity IDs
     * - All component bitmasks
     * - All numeric component data (TypedArrays)
     * - Current tick count
     *
     * @returns {Object} { checksum: number, tickCount: number, entityCount: number }
     */
    captureStateChecksum() {
        // Simple but effective hash function (djb2 variant)
        let hash = 5381;
        const addToHash = (value) => {
            // Handle different value types
            if (typeof value === 'number') {
                // Convert to integer bits for consistent hashing
                // Use DataView for proper float-to-int conversion
                if (!this._checksumBuffer) {
                    this._checksumBuffer = new ArrayBuffer(8);
                    this._checksumView = new DataView(this._checksumBuffer);
                }
                this._checksumView.setFloat64(0, value, true);
                const low = this._checksumView.getUint32(0, true);
                const high = this._checksumView.getUint32(4, true);
                hash = ((hash << 5) + hash + low) >>> 0;
                hash = ((hash << 5) + hash + high) >>> 0;
            } else {
                hash = ((hash << 5) + hash + (value | 0)) >>> 0;
            }
        };

        const maxEntity = this.nextEntityId;

        // Hash tick count for temporal sync verification
        addToHash(this.tickCount);

        // Hash all alive entities and their component masks
        for (let entityId = 1; entityId < maxEntity; entityId++) {
            if (!this.entityAlive[entityId]) continue;

            addToHash(entityId);
            const maskBase = entityId * this.MASK_UINT32_COUNT;
            for (let w = 0; w < this.MASK_UINT32_COUNT; w++) {
                addToHash(this.entityComponentMask[maskBase + w]);
            }
        }

        // Hash all numeric component data (deterministic order via sorted keys)
        const sortedKeys = Array.from(this._numericArrays.keys()).sort();
        for (const key of sortedKeys) {
            // Skip client-only components
            const componentType = key.split('.')[0];
            if (this._clientOnlyComponents.has(componentType)) continue;

            const arr = this._numericArrays.get(key);
            for (let entityId = 1; entityId < maxEntity; entityId++) {
                if (!this.entityAlive[entityId]) continue;
                // Only hash if entity has this component
                const typeId = this._componentTypeId.get(componentType);
                if (typeId !== undefined && this._hasComponentBit(entityId, typeId)) {
                    addToHash(arr[entityId]);
                }
            }
        }

        return {
            checksum: hash,
            tickCount: this.tickCount,
            entityCount: this.entityCount
        };
    }

    /**
     * Compare two state checksums for determinism validation.
     * Logs detailed info if mismatch detected.
     *
     * @param {Object} localState - Local checksum from captureStateChecksum()
     * @param {Object} remoteState - Remote checksum from captureStateChecksum()
     * @returns {boolean} True if states match, false if desync detected
     */
    validateStateSync(localState, remoteState) {
        if (localState.tickCount !== remoteState.tickCount) {
            console.warn(`[Desync] Tick mismatch: local=${localState.tickCount}, remote=${remoteState.tickCount}`);
            return false;
        }

        if (localState.entityCount !== remoteState.entityCount) {
            console.warn(`[Desync] Entity count mismatch at tick ${localState.tickCount}: local=${localState.entityCount}, remote=${remoteState.entityCount}`);
            return false;
        }

        if (localState.checksum !== remoteState.checksum) {
            console.warn(`[Desync] State checksum mismatch at tick ${localState.tickCount}: local=${localState.checksum}, remote=${remoteState.checksum}`);
            return false;
        }

        return true;
    }

    /**
     * Apply ECS data from server (handles both full sync and delta sync)
     */
    applyECSData(data) {
        // Entities the sender has past this storage's end: grow first (its writes index slots directly)
        if (data.nextEntityId >= this.MAX_ENTITIES - 1) this._growEntityStorage(data.nextEntityId);
        // Check if this is a full sync or delta sync
        if (data.fullSync !== false) {
            this._applyFullECSData(data);
        } else {
            this._applyDeltaECSData(data);
        }

        // Common cleanup for both sync types
        this._finalizeECSSync(data);
    }

    /**
     * Apply full ECS sync - replaces all state
     */
    _applyFullECSData(data) {
        this._queryEpoch++;
        if (data.idPool) {
            this._freeIds = data.idPool.free.map(e => [e[0], e[1]]);
            this._freeHead = 0;
            this._idClockBase = data.idPool.clock - this.tickCount;
        }
        const maxEntity = data.nextEntityId || this.nextEntityId;

        // Clear and apply entity alive flags from sparse format
        this.entityAlive.fill(0, 0, maxEntity);
        if (data.entityAlive) {
            for (const entityIdStr of Object.keys(data.entityAlive)) {
                this.entityAlive[parseInt(entityIdStr, 10)] = 1;
            }
        }

        // Build bitmask for client-only components to preserve (8 Uint32s for 256 component types)
        const clientOnlyMask = new Uint32Array(this.MASK_UINT32_COUNT);
        for (const componentType of this._clientOnlyComponents) {
            const typeId = this._componentTypeId.get(componentType);
            if (typeId !== undefined) {
                const wordIndex = Math.floor(typeId / 32);
                const bit = typeId % 32;
                clientOnlyMask[wordIndex] |= (1 << bit);
            }
        }

        // Apply component masks from sparse format, preserving client-only component bits
        for (let i = 0; i < maxEntity; i++) {
            const maskBase = i * this.MASK_UINT32_COUNT;
            // Preserve client-only bits from current mask, clear the rest
            for (let w = 0; w < this.MASK_UINT32_COUNT; w++) {
                const preserved = this.entityComponentMask[maskBase + w] & clientOnlyMask[w];
                this.entityComponentMask[maskBase + w] = preserved;
            }
        }
        if (data.entityComponentMask) {
            for (const [entityIdStr, mask] of Object.entries(data.entityComponentMask)) {
                const entityId = parseInt(entityIdStr, 10);
                const maskBase = entityId * this.MASK_UINT32_COUNT;
                // Merge server mask with preserved client-only bits
                // Handle both old format (2 elements) and new format (8 elements)
                const maskLen = Math.min(mask.length, this.MASK_UINT32_COUNT);
                for (let w = 0; w < maskLen; w++) {
                    this.entityComponentMask[maskBase + w] |= mask[w];
                }
            }
        }

        // Apply numeric arrays - only clear/replace arrays that server sends
        // Skip client-only components even if server sends them (backwards compatibility)
        for (const [key, sparse] of Object.entries(data.numericArrays || {})) {
            const componentType = key.split('.')[0];
            if (this._clientOnlyComponents.has(componentType)) {
                continue;  // Don't apply client-only components from server
            }

            let arr = this._numericArrays.get(key);
            if (!arr) {
                arr = this._entityArray(Float32Array);
                this._numericArrays.set(key, arr);
            }
            // Clear this specific array before applying server data
            arr.fill(0, 0, maxEntity);
            // Apply server values
            for (const [entityIdStr, value] of Object.entries(sparse)) {
                arr[parseInt(entityIdStr, 10)] = this._fromSyncValue(value);
            }
        }

        // Apply object components - only clear/replace components that server sends
        // Skip client-only components
        for (const [componentType, componentData] of Object.entries(data.objectComponents || {})) {
            if (this._clientOnlyComponents.has(componentType)) {
                continue;
            }

            const storage = this._getObjectStorage(componentType);
            // Clear this specific component type before applying server data
            for (let i = 0; i < maxEntity; i++) {
                storage[i] = undefined;
            }
            // Apply server values
            for (const [entityIdStr, value] of Object.entries(componentData)) {
                storage[parseInt(entityIdStr, 10)] = value;
            }
        }
    }

    /**
     * Apply delta ECS sync - only applies changes
     */
    _applyDeltaECSData(data) {
        this._queryEpoch++;
        // Apply entity deaths
        if (data.entityDead) {
            for (const entityId of data.entityDead) {
                this.entityAlive[entityId] = 0;
                // Clear all mask words for dead entity
                const maskBase = entityId * this.MASK_UINT32_COUNT;
                for (let w = 0; w < this.MASK_UINT32_COUNT; w++) {
                    this.entityComponentMask[maskBase + w] = 0;
                }
            }
        }

        // Apply new/changed alive entities
        if (data.entityAlive) {
            for (const entityIdStr of Object.keys(data.entityAlive)) {
                this.entityAlive[parseInt(entityIdStr, 10)] = 1;
            }
        }

        // Apply component mask changes, preserving client-only component bits
        if (data.entityComponentMask) {
            // Build bitmask for client-only components to preserve (8 Uint32s for 256 component types)
            const clientOnlyMask = new Uint32Array(this.MASK_UINT32_COUNT);
            for (const componentType of this._clientOnlyComponents) {
                const typeId = this._componentTypeId.get(componentType);
                if (typeId !== undefined) {
                    const wordIndex = Math.floor(typeId / 32);
                    const bit = typeId % 32;
                    clientOnlyMask[wordIndex] |= (1 << bit);
                }
            }

            for (const [entityIdStr, mask] of Object.entries(data.entityComponentMask)) {
                const entityId = parseInt(entityIdStr, 10);
                const maskBase = entityId * this.MASK_UINT32_COUNT;
                // Handle both old format (2 elements) and new format (8 elements)
                const maskLen = Math.min(mask.length, this.MASK_UINT32_COUNT);
                for (let w = 0; w < maskLen; w++) {
                    // Preserve client-only bits, apply server bits
                    const preserved = this.entityComponentMask[maskBase + w] & clientOnlyMask[w];
                    this.entityComponentMask[maskBase + w] = mask[w] | preserved;
                }
            }
        }

        // Apply numeric array changes (only changed values)
        // Skip client-only components
        for (const [key, sparse] of Object.entries(data.numericArrays || {})) {
            const componentType = key.split('.')[0];
            if (this._clientOnlyComponents.has(componentType)) {
                continue;
            }

            let arr = this._numericArrays.get(key);
            if (!arr) {
                arr = this._entityArray(Float32Array);
                this._numericArrays.set(key, arr);
            }
            for (const [entityIdStr, value] of Object.entries(sparse)) {
                arr[parseInt(entityIdStr, 10)] = this._fromSyncValue(value);
            }
        }

        // Apply object component changes - skip client-only
        for (const [componentType, componentData] of Object.entries(data.objectComponents || {})) {
            if (this._clientOnlyComponents.has(componentType)) {
                continue;
            }

            const storage = this._getObjectStorage(componentType);
            for (const [entityIdStr, value] of Object.entries(componentData)) {
                const entityId = parseInt(entityIdStr, 10);
                if (value === null) {
                    // null means removed
                    storage[entityId] = undefined;
                } else {
                    storage[entityId] = value;
                }
            }
        }
    }

    /**
     * Finalize ECS sync - common cleanup for both full and delta
     */
    _finalizeECSSync(data) {
        this._queryEpoch++;
        // Sync entity ID counter
        if (data.nextEntityId !== undefined) {
            this.nextEntityId = data.nextEntityId;
        }

        // Clear all cached proxies since data has been overwritten
        for (const [, componentCache] of this._proxyCache) {
            componentCache.clear();
        }
    }

    /**
     * Update specific fields of a component
     * For numeric components (TypedArray storage), this is the only way to persist changes
     * For object components, this also works (direct mutation still works for those)
     * @param {number} entityId
     * @param {string} componentType
     * @param {Object} updates - Object with field updates, e.g. { current: 50 } or { 'nested.field': 10 }
     */
    updateComponent(entityId, componentType, updates) {
        const typeId = this._componentTypeId.get(componentType);
        if (typeId === undefined) return;
        if (!this._hasComponentBit(entityId, typeId)) return;

        const componentInfo = this._numericComponentInfo.get(componentType);
        if (componentInfo && componentInfo.isNumeric) {
            // Write to TypedArrays (convert null to storage sentinel)
            for (const fieldPath in updates) {
                this._setNumericField(componentType, entityId, fieldPath, this._toStorageValue(updates[fieldPath]));
            }
        } else {
            // Update object storage
            const storage = this._objectComponents.get(componentType);
            if (storage && storage[entityId]) {
                for (const fieldPath in updates) {
                    if (fieldPath.includes('.')) {
                        // Handle nested paths
                        this._setNestedValue(storage[entityId], fieldPath, updates[fieldPath]);
                    } else {
                        storage[entityId][fieldPath] = updates[fieldPath];
                    }
                }
            }
        }
    }

    /**
     * Set a nested value in an object using dot notation path
     */
    _setNestedValue(obj, path, value) {
        const parts = path.split('.');
        let current = obj;
        for (let i = 0; i < parts.length - 1; i++) {
            if (current[parts[i]] === undefined) {
                current[parts[i]] = {};
            }
            current = current[parts[i]];
        }
        current[parts[parts.length - 1]] = value;
    }

    hasComponent(entityId, componentType) {
        const typeId = this._componentTypeId.get(componentType);
        if (typeId === undefined) return false;
        return this._hasComponentBit(entityId, typeId);
    }

    getEntitiesWith(...componentTypes) {
        // Create cache key from component types
        const queryKey = componentTypes.join(',');

        // Get or create reusable result array for this query
        // This avoids allocations - each unique query gets one array that's reused forever
        let result = this._queryCache.get(queryKey);
        if (!result) {
            result = [];
            this._queryCache.set(queryKey, result);
        }
        result.length = 0;  // Clear without deallocating (keeps underlying buffer)

        // Unchanged since last asked: the same entities, in the same (ascending) order
        const known = this._queryResults.get(queryKey);
        if (known && known.epoch === this._queryEpoch && known.typeIds.length > 0) {
            let fresh = true;
            for (let i = 0; i < known.typeIds.length; i++) {
                if (this._typeVersion[known.typeIds[i]] !== known.versions[i]) { fresh = false; break; }
            }
            if (fresh) {
                const ids = known.ids;
                for (let i = 0; i < ids.length; i++) result.push(ids[i]);
                return result;
            }
        }

        // Build query bitmask from component types (8 Uint32s for 256 component types)
        const queryMask = new Uint32Array(this.MASK_UINT32_COUNT);
        for (const componentType of componentTypes) {
            const typeId = this._componentTypeId.get(componentType);
            if (typeId === undefined) {
                // Component type doesn't exist yet, no entities can have it
                return result;  // Return empty reusable array
            }
            const wordIndex = Math.floor(typeId / 32);
            const bit = typeId % 32;
            queryMask[wordIndex] |= (1 << bit);
        }

        // Scan all entities using bitmask matching
        // This is cache-friendly because we iterate contiguously through TypedArrays
        const alive = this.entityAlive;
        const masks = this.entityComponentMask;
        const maxId = this.nextEntityId;
        const maskCount = this.MASK_UINT32_COUNT;

        for (let entityId = 1; entityId < maxId; entityId++) {
            // Skip dead entities
            if (!alive[entityId]) continue;

            // Check if entity has all required components via bitmask
            const maskBase = entityId * maskCount;
            let match = true;
            for (let w = 0; w < maskCount; w++) {
                // Use >>>0 to ensure unsigned comparison (fixes bit 31 signed/unsigned mismatch)
                if (((masks[maskBase + w] & queryMask[w]) >>> 0) !== queryMask[w]) {
                    match = false;
                    break;
                }
            }
            if (match) {
                result.push(entityId);
            }
        }

        const typeIds = componentTypes.map(t => this._componentTypeId.get(t));
        this._queryResults.set(queryKey, {
            epoch: this._queryEpoch,
            typeIds,
            versions: typeIds.map(id => this._typeVersion[id]),
            ids: result.slice()
        });
        return result;
    }
    
    /**
     * Get all alive entity IDs
     * @returns {number[]} Array of alive entity IDs
     */
    getAllEntities() {
        const result = [];
        const alive = this.entityAlive;
        const maxId = this.nextEntityId;
        for (let entityId = 1; entityId < maxId; entityId++) {
            if (alive[entityId]) {
                result.push(entityId);
            }
        }
        return result;
    }

    /**
     * Check if an entity exists
     * @param {number} entityId
     * @returns {boolean}
     */
    entityExists(entityId) {
        return entityId > 0 && entityId < this.MAX_ENTITIES && this.entityAlive[entityId] === 1;
    }

    // ============================================
    // HIGH-PERFORMANCE ITERATION API
    // ============================================

    /**
     * Get the contiguous entity ID range for entities with a specific component.
     * This is optimal when entities are created sequentially and not destroyed.
     *
     * @param {string} componentType - The component type to query
     * @returns {{start: number, end: number, count: number, contiguous: boolean}}
     *          start: first entity ID with component
     *          end: last entity ID + 1 (exclusive, for loop compatibility)
     *          count: number of entities with this component
     *          contiguous: true if all entities in range have the component (no gaps)
     *
     * @example
     * // Fast iteration when entities are contiguous:
     * const range = game.getEntityRange('boidTag');
     * const posX = game.getFieldArray('position', 'x');
     * if (range.contiguous) {
     *     for (let eid = range.start; eid < range.end; eid++) {
     *         posX[eid] += 1; // Direct array access, no indirection
     *     }
     * }
     */
    getEntityRange(componentType) {
        const typeId = this._componentTypeId.get(componentType);
        if (typeId === undefined) {
            return { start: 0, end: 0, count: 0, contiguous: true };
        }

        const alive = this.entityAlive;
        const masks = this.entityComponentMask;
        const maxId = this.nextEntityId;
        const wordIndex = Math.floor(typeId / 32);
        const bit = 1 << (typeId % 32);
        const maskCount = this.MASK_UINT32_COUNT;

        let start = 0;
        let end = 0;
        let count = 0;

        // Find first and last entity with this component
        for (let entityId = 1; entityId < maxId; entityId++) {
            if (alive[entityId] && (masks[entityId * maskCount + wordIndex] & bit)) {
                if (start === 0) start = entityId;
                end = entityId + 1;
                count++;
            }
        }

        // Check if contiguous (no gaps)
        const contiguous = (end - start) === count;

        return { start, end, count, contiguous };
    }

    /**
     * High-performance entity iteration without array allocation.
     * Calls the callback for each entity with the specified components.
     *
     * @param {string|string[]} componentTypes - Component type(s) to query
     * @param {function(entityId: number): void} callback - Called for each matching entity
     *
     * @example
     * game.forEachEntity('boidTag', (eid) => {
     *     posX[eid] += headX[eid] * speed;
     * });
     */
    forEachEntity(componentTypes, callback) {
        const types = Array.isArray(componentTypes) ? componentTypes : [componentTypes];

        // Build query bitmask (8 Uint32s for 256 component types)
        const queryMask = new Uint32Array(this.MASK_UINT32_COUNT);
        for (const componentType of types) {
            const typeId = this._componentTypeId.get(componentType);
            if (typeId === undefined) return; // No entities can match
            const wordIndex = Math.floor(typeId / 32);
            const bit = typeId % 32;
            queryMask[wordIndex] |= (1 << bit);
        }

        const alive = this.entityAlive;
        const masks = this.entityComponentMask;
        const maxId = this.nextEntityId;
        const maskCount = this.MASK_UINT32_COUNT;

        for (let entityId = 1; entityId < maxId; entityId++) {
            if (!alive[entityId]) continue;
            const maskBase = entityId * maskCount;
            let match = true;
            for (let w = 0; w < maskCount; w++) {
                if ((masks[maskBase + w] & queryMask[w]) !== queryMask[w]) {
                    match = false;
                    break;
                }
            }
            if (match) {
                callback(entityId);
            }
        }
    }

    /**
     * Iterate over a contiguous range of entities.
     * Use this when you know entities were created sequentially and not destroyed.
     * This is the fastest iteration method - no component checks, pure array access.
     *
     * @param {number} start - First entity ID (inclusive)
     * @param {number} end - Last entity ID (exclusive)
     * @param {function(entityId: number): void} callback
     *
     * @example
     * const range = game.getEntityRange('boidTag');
     * if (range.contiguous) {
     *     game.forEachInRange(range.start, range.end, (eid) => {
     *         posX[eid] += headX[eid] * speed;
     *     });
     * }
     */
    forEachInRange(start, end, callback) {
        for (let entityId = start; entityId < end; entityId++) {
            callback(entityId);
        }
    }

    /**
     * Get multiple field arrays at once for a component.
     * More efficient than multiple getFieldArray calls.
     *
     * @param {string} componentType
     * @param {...string} fieldPaths - Field paths to retrieve
     * @returns {Float32Array[]} Array of TypedArrays in the same order as fieldPaths
     *
     * @example
     * const [posX, posY, posZ] = game.getFields('position', 'x', 'y', 'z');
     */
    getFields(componentType, ...fieldPaths) {
        return fieldPaths.map(fieldPath => {
            const key = `${componentType}.${fieldPath}`;
            return this._numericArrays.get(key);
        });
    }

    /**
     * Get count of alive entities
     * @returns {number}
     */
    getEntityCount() {
        return this.entityCount;
    }

    /**
     * Get all component types for an entity
     * @param {number} entityId
     * @returns {string[]} Array of component type names
     */
    getEntityComponentTypes(entityId) {
        if (!this.entityAlive[entityId]) return [];

        const result = [];
        const maskBase = entityId * this.MASK_UINT32_COUNT;

        // Check all 256 possible component types (8 words x 32 bits)
        for (let w = 0; w < this.MASK_UINT32_COUNT; w++) {
            const mask = this.entityComponentMask[maskBase + w];
            if (mask === 0) continue; // Skip empty words
            for (let bit = 0; bit < 32; bit++) {
                if (mask & (1 << bit)) {
                    const typeId = w * 32 + bit;
                    const name = this._componentTypeNames[typeId];
                    if (name) result.push(name);
                }
            }
        }

        return result;
    }

    /**
     * Iterate over entities with specific components without allocating arrays
     * Calls callback(entityId) for each matching entity
     * @param {string[]} componentTypes - Component types to match
     * @param {function} callback - Called with each matching entityId
     */
    forEachEntityWith(componentTypes, callback) {
        // Build query bitmask (8 Uint32s for 256 component types)
        const queryMask = new Uint32Array(this.MASK_UINT32_COUNT);
        for (const componentType of componentTypes) {
            const typeId = this._componentTypeId.get(componentType);
            if (typeId === undefined) return; // No entities can match
            const wordIndex = Math.floor(typeId / 32);
            const bit = typeId % 32;
            queryMask[wordIndex] |= (1 << bit);
        }

        const alive = this.entityAlive;
        const masks = this.entityComponentMask;
        const maxId = this.nextEntityId;
        const maskCount = this.MASK_UINT32_COUNT;

        for (let entityId = 1; entityId < maxId; entityId++) {
            if (!alive[entityId]) continue;
            const maskBase = entityId * maskCount;
            let match = true;
            for (let w = 0; w < maskCount; w++) {
                if ((masks[maskBase + w] & queryMask[w]) !== queryMask[w]) {
                    match = false;
                    break;
                }
            }
            if (match) {
                callback(entityId);
            }
        }
    }

    /**
     * Clear all entities and reset the ECS state
     */
    clearAllEntities() {
        this._queryEpoch++;
        // Clear all object storage
        for (const storage of this._objectComponents.values()) {
            storage.fill(undefined);
        }

        // Reset TypedArrays
        this.entityAlive.fill(0);
        this.entityComponentMask.fill(0);

        // Reset entity management
        this.nextEntityId = 1;
        this.entityCount = 0;
        this._freeIds = [];
        this._freeHead = 0;

        // Invalidate query cache
        this._queryCache.clear();
    }

    triggerEvent(eventName, data) {
        for (let i = 0; i < this.systems.length; i++) {
            const system = this.systems[i];
            if (system[eventName]) {
                system[eventName](data);
            }
        }
    }

    gameOver() {
        this.state.gameOver = true;
    }

    gameVictory() {
        this.state.victory = true;
    }

    /**
     * End the game with result data
     * Sets phase to ended and triggers onGameEnd event for local handling
     * Note: For online games, scenario systems should call broadcastGameEnd service first
     * @param {Object} result - Game result data built by the scenario system
     */
    endGame(result) {
        this.state.phase = this.enums?.gamePhase?.ended ?? 'ended';
        this.triggerEvent('onGameEnd', result);
    }

    resetCurrentTime() {
        this.state.now = 0;
        this.lastTime = 0;
        this.currentTime = 0;
        this._idClockBase += this.tickCount;
        this.tickCount = 0;
        this.time.now = 0;
        this.time.tick = 0;
    }

    getComponents(){
        if(!this.components){
            this.components = this.componentGenerator.getComponents();
        }
        return this.components;
    }

    getComponentSchema(componentId) {
        return this.componentGenerator.getSchema(componentId);
    }

    /**
     * Get enum map with toIndex and toValue
     * @param {string} enumName - The enum name (e.g., 'team', 'element', 'projectiles')
     * @returns {Object} { toIndex: {string->number}, toValue: [number->string] }
     */
    getEnumMap(enumName) {
        return this.componentGenerator.getEnumMap(enumName);
    }

    /**
     * Get a collection item by numeric index
     * @param {string} collectionName - The collection name (e.g., 'levels', 'units')
     * @param {number} index - The numeric index
     * @returns {Object|undefined} The collection item, or undefined if not found
     */
    getCollectionItem(collectionName, index) {
        const enumMap = this.componentGenerator.getEnumMap(collectionName);
        if (!enumMap?.toValue?.[index]) return undefined;
        const key = enumMap.toValue[index];
        return this.getCollections()[collectionName]?.[key];
    }

    /**
     * Get a collection item key (string name) by numeric index
     * @param {string} collectionName - The collection name (e.g., 'levels', 'units')
     * @param {number} index - The numeric index
     * @returns {string|undefined} The collection key, or undefined if not found
     */
    getCollectionKey(collectionName, index) {
        const enumMap = this.componentGenerator.getEnumMap(collectionName);
        return enumMap?.toValue?.[index];
    }

    /**
     * Get all enums as a convenient lookup object
     * Usage: const enums = game.getEnums();
     *        components.team({ team: enums.team.left })
     * @returns {Object} { team: { neutral: 0, hostile: 1, ... }, element: { ... }, ... }
     */
    getEnums() {
        if (!this._enums) {
            this._enums = this.componentGenerator.getEnums();
        }
        return this._enums;
    }

    /**
     * Get reverse enum lookup (index → key)
     * Usage: const reverseEnums = game.getReverseEnums();
     *        const levelName = reverseEnums.levels[levelIndex];
     * @returns {Object} { levels: { 0: 'level_1', 1: 'level_2' }, ... }
     */
    getReverseEnums() {
        if (!this._reverseEnums) {
            this._reverseEnums = this.componentGenerator.getReverseEnums();
        }
        return this._reverseEnums;
    }

    getUnitTypeDef(unitTypeComponent) {
        if (!unitTypeComponent || unitTypeComponent.collection === -1 || unitTypeComponent.type === -1) {
            return null;
        }

        const collections = this.getCollections();
        const collectionEnumMap = this.getEnumMap('objectTypeDefinitions');
        const collectionName = collectionEnumMap?.toValue?.[unitTypeComponent.collection];

        if (!collectionName || !collections[collectionName]) {
            return null;
        }

        const typeEnumMap = this.getEnumMap(collectionName);
        const typeName = typeEnumMap?.toValue?.[unitTypeComponent.type];

        if (!typeName) {
            return null;
        }

        const def = collections[collectionName][typeName];
        // Include resolved names for convenience
        if (def) {
            return {
                ...def,
                id: typeName,
                collection: collectionName
            };
        }
        return null;
    }
}


// Assign to global.GUTS for server
if (typeof global !== 'undefined' && global.GUTS) {
    global.GUTS.BaseECSGame = BaseECSGame;
}

// ES6 exports for webpack bundling
export default BaseECSGame;
export { BaseECSGame };
