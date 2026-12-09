/** 生成物：UI 生成契约冻结自已签发包 wst-ops@1.0.0（吸收 OMF v9 §8：控件映射/布局默认/审批双按钮）。 */
import type { UiMap } from '@dsh-onto/core'

export const UI_MAP: UiMap = {
  "scenarioId": "SCN-WST-HAZARD-MIX",
  "layouts": {
    "SINGLE_FORM": {
      "kind": "SINGLE_FORM",
      "labelAlign": "right",
      "controlAlign": "left",
      "controlsPerRow": 2,
      "fullRowTypes": [
        "TEXTAREA"
      ],
      "editInModal": false
    },
    "LIST_MAINTENANCE": {
      "kind": "LIST_MAINTENANCE",
      "labelAlign": "right",
      "controlAlign": "left",
      "controlsPerRow": 2,
      "fullRowTypes": [
        "TEXTAREA"
      ],
      "editInModal": true
    },
    "MASTER_DETAIL_FORM": {
      "kind": "MASTER_DETAIL_FORM",
      "labelAlign": "right",
      "controlAlign": "left",
      "controlsPerRow": 3,
      "fullRowTypes": [
        "TEXTAREA"
      ],
      "editInModal": false
    },
    "QUERY_LIST": {
      "kind": "QUERY_LIST",
      "labelAlign": "right",
      "controlAlign": "left",
      "controlsPerRow": 3,
      "fullRowTypes": [
        "TEXTAREA"
      ],
      "editInModal": false
    }
  },
  "objects": {
    "OBJ-WST-BIN": {
      "id": "OBJ-WST-BIN",
      "name": "垃圾桶",
      "attributes": [
        {
          "name": "binId",
          "type": "string",
          "control": "TEXTBOX",
          "required": true
        },
        {
          "name": "binNo",
          "type": "string",
          "control": "TEXTBOX",
          "required": true
        },
        {
          "name": "zone",
          "type": "enum",
          "control": "COMBO",
          "required": false,
          "enumValuesRef": "dict-wst-zone"
        },
        {
          "name": "wasteType",
          "type": "enum",
          "control": "COMBO",
          "required": false,
          "enumValuesRef": "dict-wst-waste-type"
        },
        {
          "name": "fillLevel",
          "type": "float",
          "control": "NUMBER",
          "required": false
        },
        {
          "name": "lastEmptiedAt",
          "type": "date",
          "control": "DATEPICKER",
          "required": false
        }
      ]
    },
    "OBJ-WST-ROUTE": {
      "id": "OBJ-WST-ROUTE",
      "name": "清运路线",
      "attributes": [
        {
          "name": "routeId",
          "type": "string",
          "control": "TEXTBOX",
          "required": true
        },
        {
          "name": "routeNo",
          "type": "string",
          "control": "TEXTBOX",
          "required": true
        },
        {
          "name": "stopCount",
          "type": "int",
          "control": "NUMBER",
          "required": false
        },
        {
          "name": "plannedMinutes",
          "type": "int",
          "control": "NUMBER",
          "required": false
        }
      ]
    }
  },
  "behaviors": {
    "BHV-WST-MIX": {
      "id": "BHV-WST-MIX",
      "name": "混投事件",
      "fields": []
    },
    "BHV-WST-DUMP": {
      "id": "BHV-WST-DUMP",
      "name": "清运事件",
      "fields": []
    }
  },
  "dicts": {
    "dict-wst-waste-type": {
      "values": [
        "kitchen",
        "recyclable",
        "hazardous",
        "general",
        "organic"
      ],
      "disabled": [],
      "labels": {}
    },
    "dict-wst-zone": {
      "values": [
        "canteen",
        "dorm",
        "lab",
        "teaching",
        "office",
        "sport"
      ],
      "disabled": [],
      "labels": {}
    }
  }
}
