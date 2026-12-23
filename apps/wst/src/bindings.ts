/** 生成物：映射契约冻结自已签发包 wst-ops@1.2.0（api-to-plugin S2.4）。 */
import type { ApiShape, O1SourceMap } from '@dsh-onto/core'

export const BINDINGS = {
  mode: 'connector' as 'dataset' | 'connector',
  sourceId: "SRC-WST-CORE",
  scenarioId: "SCN-WST-HAZARD-MIX",
  packageName: "wst-ops",
  packageVersion: "1.2.0",
  shape: {
  "mode": "snapshot",
  "path": "/api/v1/bin-snapshot",
  "collectionPaths": {
    "bins": "bins",
    "routes": "routes",
    "dumps": "dumps",
    "alerts": "alerts"
  },
  "pagination": {
    "mode": "none"
  }
} as ApiShape,
  maps: [
  {
    "id": "SM-WST-BIN",
    "collection": "bins",
    "objectType": "OBJ-WST-BIN",
    "idTemplate": "<binId>",
    "timeField": "lastEmptiedAt",
    "fields": [
      {
        "source": "binId",
        "target": "binId"
      },
      {
        "source": "binNo",
        "target": "binNo"
      },
      {
        "source": "zone",
        "target": "zone"
      },
      {
        "source": "wasteType",
        "target": "wasteType"
      },
      {
        "source": "fillLevel",
        "target": "fillLevel"
      },
      {
        "source": "fillLevel",
        "target": "fillRatio"
      },
      {
        "source": "hazardFlag",
        "target": "hazardFlag"
      },
      {
        "source": "lastEmptiedAt",
        "target": "lastEmptiedAt"
      }
    ]
  },
  {
    "id": "SM-WST-ROUTE",
    "collection": "routes",
    "objectType": "OBJ-WST-ROUTE",
    "idTemplate": "<routeId>"
  },
  {
    "id": "SM-WST-COVERS",
    "kind": "relation",
    "collection": "routes",
    "relationType": "REL-WST-COVERS",
    "from": "self",
    "to": {
      "field": "covers"
    },
    "targetCollection": "bins"
  },
  {
    "id": "SM-WST-ALERT",
    "kind": "candidate",
    "collection": "alerts",
    "idField": "alertId",
    "objectRefField": "binId",
    "objectType": "OBJ-WST-BIN",
    "features": {
      "fillRatio": "features.fillRatio",
      "mixCount": "features.mixCount",
      "hazardFlag": "features.hazardFlag"
    },
    "tagsField": "tags"
  },
  {
    "id": "SM-WST-DUMP",
    "kind": "behavior",
    "collection": "dumps",
    "behaviorType": "BHV-WST-DUMP",
    "objectRefTemplate": "<binId>",
    "timeField": "at"
  },
  {
    "id": "SM-WST-MIX",
    "kind": "behavior-list",
    "collection": "bins",
    "behaviorType": "BHV-WST-MIX",
    "objectRefTemplate": "<binId>",
    "eventsPath": "mixEvents",
    "timeField": "at"
  }
] as O1SourceMap[],
}
