/** 生成物：UI 生成契约冻结自已签发包 ebike-charging@1.1.0（吸收 OMF v9 §8：控件映射/布局默认/审批双按钮）。 */
import type { UiMap } from '@dsh-onto/core'

export const UI_MAP: UiMap = {
  "scenarioId": "SCN-EBC-CHARGE-RISK",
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
    "OBJ-EBC-BUILDING": {
      "id": "OBJ-EBC-BUILDING",
      "name": "楼栋",
      "attributes": [
        {
          "name": "buildingId",
          "type": "string",
          "control": "TEXTBOX",
          "required": true
        },
        {
          "name": "buildingNo",
          "type": "string",
          "control": "TEXTBOX",
          "required": true
        },
        {
          "name": "areaType",
          "type": "enum",
          "control": "COMBO",
          "required": false,
          "enumValuesRef": "dict-ebc-area-type"
        },
        {
          "name": "unitCount",
          "type": "int",
          "control": "NUMBER",
          "required": false
        },
        {
          "name": "floors",
          "type": "int",
          "control": "NUMBER",
          "required": false
        },
        {
          "name": "chargerPortRatio",
          "type": "float",
          "control": "NUMBER",
          "required": false
        }
      ]
    },
    "OBJ-EBC-CHARGER": {
      "id": "OBJ-EBC-CHARGER",
      "name": "充电设施",
      "attributes": [
        {
          "name": "chargerId",
          "type": "string",
          "control": "TEXTBOX",
          "required": true
        },
        {
          "name": "chargerNo",
          "type": "string",
          "control": "TEXTBOX",
          "required": true
        },
        {
          "name": "portCount",
          "type": "int",
          "control": "NUMBER",
          "required": false
        },
        {
          "name": "certified",
          "type": "int",
          "control": "NUMBER",
          "required": false
        },
        {
          "name": "lastInspectedAt",
          "type": "date",
          "control": "DATEPICKER",
          "required": false
        }
      ]
    }
  },
  "behaviors": {
    "BHV-EBC-FLYCHARGE": {
      "id": "BHV-EBC-FLYCHARGE",
      "name": "飞线充电事件",
      "fields": []
    },
    "BHV-EBC-INDOOR": {
      "id": "BHV-EBC-INDOOR",
      "name": "入户充电事件",
      "fields": []
    },
    "BHV-EBC-BLOCKAGE": {
      "id": "BHV-EBC-BLOCKAGE",
      "name": "堵塞疏散通道事件",
      "fields": []
    }
  },
  "dicts": {
    "dict-ebc-area-type": {
      "values": [
        "highrise",
        "multistory",
        "selfbuilt"
      ],
      "disabled": [],
      "labels": {
        "highrise": "高层住宅",
        "multistory": "多层住宅",
        "selfbuilt": "自建房"
      }
    }
  }
}
