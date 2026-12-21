/** 生成物：UI 生成契约冻结自已签发包 wst-ops@1.2.0（吸收 OMF v9 §8：控件映射/布局默认/审批双按钮）。 */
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
          "name": "fillRatio",
          "type": "float",
          "control": "NUMBER",
          "required": false
        },
        {
          "name": "hazardFlag",
          "type": "int",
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
      "fields": [
        {
          "name": "binRef",
          "type": "ref",
          "control": "POPUP_SELECT",
          "required": true,
          "refTypes": [
            "OBJ-WST-BIN"
          ]
        },
        {
          "name": "dueDate",
          "type": "date",
          "control": "DATEPICKER",
          "required": true
        },
        {
          "name": "budgetAmount",
          "type": "float",
          "control": "NUMBER",
          "required": false
        },
        {
          "name": "urgent",
          "type": "bool",
          "control": "CHECKBOX",
          "required": false
        },
        {
          "name": "note",
          "type": "string",
          "control": "TEXTAREA",
          "required": false
        }
      ],
      "approval": {
        "decisionKind": "both",
        "buttons": [
          {
            "id": "DRAFT",
            "role": "draft"
          },
          {
            "id": "SUBMIT",
            "role": "submit"
          }
        ],
        "outcomes": [
          "APPROVE",
          "REJECT",
          "RETURN"
        ]
      }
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
      "labels": {
        "kitchen": "厨余垃圾",
        "recyclable": "可回收物",
        "hazardous": "危险废物",
        "general": "一般垃圾",
        "organic": "园林有机垃圾"
      }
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
      "labels": {
        "canteen": "食堂区",
        "dorm": "宿舍区",
        "lab": "实验区",
        "teaching": "教学区",
        "office": "办公区",
        "sport": "运动区"
      }
    }
  },
  "ruleNames": {
    "RULE-WST-SCORE-FILL": "满溢风险",
    "RULE-WST-SCORE-MIX": "危险混投",
    "RULE-WST-SCORE-HAZARD": "危废标记",
    "RULE-WST-EXCL-CLEARED": "已核销白名单排除",
    "RULE-WST-EXCL-RECENT-EMPTY": "近期已清运降权"
  }
}
