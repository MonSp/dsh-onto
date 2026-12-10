/** 生成物：UI 生成契约冻结自已签发包 used-car-risk@1.1.0（吸收 OMF v9 §8：控件映射/布局默认/审批双按钮）。 */
import type { UiMap } from '@dsh-onto/core'

export const UI_MAP: UiMap = {
  "scenarioId": "SCN-UCR-PRE-DEAL-SCREEN",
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
    "OBJ-UCR-VEHICLE": {
      "id": "OBJ-UCR-VEHICLE",
      "name": "车辆",
      "attributes": [
        {
          "name": "vin",
          "type": "string",
          "control": "TEXTBOX",
          "required": true
        },
        {
          "name": "plateNo",
          "type": "string",
          "control": "TEXTBOX",
          "required": false
        },
        {
          "name": "brandModel",
          "type": "string",
          "control": "TEXTBOX",
          "required": false
        },
        {
          "name": "firstRegDate",
          "type": "date",
          "control": "DATEPICKER",
          "required": false
        },
        {
          "name": "mileage",
          "type": "int",
          "control": "NUMBER",
          "required": false
        },
        {
          "name": "emissionStd",
          "type": "enum",
          "control": "COMBO",
          "required": false,
          "enumValuesRef": "dict-ucr-emission-std"
        },
        {
          "name": "usageNature",
          "type": "enum",
          "control": "COMBO",
          "required": false,
          "enumValuesRef": "dict-ucr-usage-nature"
        },
        {
          "name": "transferCount",
          "type": "int",
          "control": "NUMBER",
          "required": false
        },
        {
          "name": "listedPrice",
          "type": "float",
          "control": "NUMBER",
          "required": false
        },
        {
          "name": "registeredOwnerName",
          "type": "string",
          "control": "TEXTBOX",
          "required": false
        }
      ]
    },
    "OBJ-UCR-SELLER": {
      "id": "OBJ-UCR-SELLER",
      "name": "卖方",
      "attributes": [
        {
          "name": "sellerId",
          "type": "string",
          "control": "TEXTBOX",
          "required": true
        },
        {
          "name": "sellerName",
          "type": "string",
          "control": "TEXTBOX",
          "required": false
        },
        {
          "name": "sellerType",
          "type": "enum",
          "control": "COMBO",
          "required": false,
          "enumValuesRef": "dict-ucr-seller-type"
        },
        {
          "name": "idNo",
          "type": "string",
          "control": "TEXTBOX",
          "required": false
        },
        {
          "name": "isRegisteredOwner",
          "type": "bool",
          "control": "CHECKBOX",
          "required": false
        },
        {
          "name": "authDocProvided",
          "type": "bool",
          "control": "CHECKBOX",
          "required": false
        }
      ]
    },
    "OBJ-UCR-BUYER": {
      "id": "OBJ-UCR-BUYER",
      "name": "买方",
      "attributes": [
        {
          "name": "buyerId",
          "type": "string",
          "control": "TEXTBOX",
          "required": true
        },
        {
          "name": "buyerName",
          "type": "string",
          "control": "TEXTBOX",
          "required": false
        },
        {
          "name": "buyerType",
          "type": "enum",
          "control": "COMBO",
          "required": false,
          "enumValuesRef": "dict-ucr-buyer-type"
        },
        {
          "name": "idNo",
          "type": "string",
          "control": "TEXTBOX",
          "required": false
        }
      ]
    },
    "OBJ-UCR-TRANSACTION": {
      "id": "OBJ-UCR-TRANSACTION",
      "name": "交易订单",
      "attributes": [
        {
          "name": "dealId",
          "type": "string",
          "control": "TEXTBOX",
          "required": true
        },
        {
          "name": "dealPrice",
          "type": "float",
          "control": "NUMBER",
          "required": false
        },
        {
          "name": "depositAmount",
          "type": "float",
          "control": "NUMBER",
          "required": false
        },
        {
          "name": "paymentMode",
          "type": "string",
          "control": "TEXTBOX",
          "required": false
        },
        {
          "name": "signedAt",
          "type": "date",
          "control": "DATEPICKER",
          "required": false
        },
        {
          "name": "deliveryAt",
          "type": "date",
          "control": "DATEPICKER",
          "required": false
        },
        {
          "name": "status",
          "type": "string",
          "control": "TEXTBOX",
          "required": false
        }
      ]
    },
    "OBJ-UCR-INSPECTION": {
      "id": "OBJ-UCR-INSPECTION",
      "name": "检测报告",
      "attributes": [
        {
          "name": "reportId",
          "type": "string",
          "control": "TEXTBOX",
          "required": true
        },
        {
          "name": "inspectorOrg",
          "type": "string",
          "control": "TEXTBOX",
          "required": false
        },
        {
          "name": "inspectedAt",
          "type": "date",
          "control": "DATEPICKER",
          "required": false
        },
        {
          "name": "structuralDamage",
          "type": "bool",
          "control": "CHECKBOX",
          "required": false
        },
        {
          "name": "floodFlag",
          "type": "bool",
          "control": "CHECKBOX",
          "required": false
        },
        {
          "name": "fireFlag",
          "type": "bool",
          "control": "CHECKBOX",
          "required": false
        },
        {
          "name": "odometerRead",
          "type": "int",
          "control": "NUMBER",
          "required": false
        },
        {
          "name": "verdict",
          "type": "string",
          "control": "TEXTAREA",
          "required": false
        }
      ]
    },
    "OBJ-UCR-OWNERSHIP": {
      "id": "OBJ-UCR-OWNERSHIP",
      "name": "权属登记",
      "attributes": [
        {
          "name": "regId",
          "type": "string",
          "control": "TEXTBOX",
          "required": true
        },
        {
          "name": "regAuthority",
          "type": "string",
          "control": "TEXTBOX",
          "required": false
        },
        {
          "name": "ownerName",
          "type": "string",
          "control": "TEXTBOX",
          "required": false
        },
        {
          "name": "lienStatus",
          "type": "enum",
          "control": "COMBO",
          "required": false,
          "enumValuesRef": "dict-ucr-lien-status"
        },
        {
          "name": "seizureFlag",
          "type": "bool",
          "control": "CHECKBOX",
          "required": false
        },
        {
          "name": "lastTransferDate",
          "type": "date",
          "control": "DATEPICKER",
          "required": false
        }
      ]
    },
    "OBJ-UCR-CLAIM": {
      "id": "OBJ-UCR-CLAIM",
      "name": "出险记录",
      "attributes": [
        {
          "name": "claimId",
          "type": "string",
          "control": "TEXTBOX",
          "required": true
        },
        {
          "name": "claimType",
          "type": "enum",
          "control": "COMBO",
          "required": false,
          "enumValuesRef": "dict-ucr-claim-type"
        },
        {
          "name": "claimAmount",
          "type": "float",
          "control": "NUMBER",
          "required": false
        },
        {
          "name": "claimedAt",
          "type": "date",
          "control": "DATEPICKER",
          "required": false
        },
        {
          "name": "repairShop",
          "type": "string",
          "control": "TEXTBOX",
          "required": false
        }
      ]
    },
    "OBJ-UCR-SERVICE": {
      "id": "OBJ-UCR-SERVICE",
      "name": "维保记录",
      "attributes": [
        {
          "name": "recordId",
          "type": "string",
          "control": "TEXTBOX",
          "required": true
        },
        {
          "name": "servicedAt",
          "type": "date",
          "control": "DATEPICKER",
          "required": false
        },
        {
          "name": "mileageAtService",
          "type": "int",
          "control": "NUMBER",
          "required": false
        },
        {
          "name": "partsReplaced",
          "type": "string",
          "control": "TEXTBOX",
          "required": false
        },
        {
          "name": "serviceOrg",
          "type": "string",
          "control": "TEXTBOX",
          "required": false
        }
      ]
    },
    "OBJ-UCR-DOCUMENT": {
      "id": "OBJ-UCR-DOCUMENT",
      "name": "交易单证",
      "attributes": [
        {
          "name": "docId",
          "type": "string",
          "control": "TEXTBOX",
          "required": true
        },
        {
          "name": "docType",
          "type": "enum",
          "control": "COMBO",
          "required": false,
          "enumValuesRef": "dict-ucr-doc-type"
        },
        {
          "name": "docNo",
          "type": "string",
          "control": "TEXTBOX",
          "required": false
        },
        {
          "name": "issuedAt",
          "type": "date",
          "control": "DATEPICKER",
          "required": false
        },
        {
          "name": "verified",
          "type": "bool",
          "control": "CHECKBOX",
          "required": false
        }
      ]
    },
    "OBJ-UCR-VALUATION": {
      "id": "OBJ-UCR-VALUATION",
      "name": "市场估值",
      "attributes": [
        {
          "name": "valuationId",
          "type": "string",
          "control": "TEXTBOX",
          "required": true
        },
        {
          "name": "marketPrice",
          "type": "float",
          "control": "NUMBER",
          "required": false
        },
        {
          "name": "valuationAt",
          "type": "date",
          "control": "DATEPICKER",
          "required": false
        },
        {
          "name": "benchmarkCount",
          "type": "int",
          "control": "NUMBER",
          "required": false
        },
        {
          "name": "valuationSource",
          "type": "string",
          "control": "TEXTBOX",
          "required": false
        }
      ]
    }
  },
  "behaviors": {
    "BHV-UCR-LIST": {
      "id": "BHV-UCR-LIST",
      "name": "车源挂牌",
      "fields": []
    },
    "BHV-UCR-INSPECT": {
      "id": "BHV-UCR-INSPECT",
      "name": "车辆检测",
      "fields": []
    },
    "BHV-UCR-VERIFY-OWNERSHIP": {
      "id": "BHV-UCR-VERIFY-OWNERSHIP",
      "name": "权属核验",
      "fields": []
    },
    "BHV-UCR-REPORT-CLAIM": {
      "id": "BHV-UCR-REPORT-CLAIM",
      "name": "出险报案",
      "fields": []
    },
    "BHV-UCR-MAINTAIN": {
      "id": "BHV-UCR-MAINTAIN",
      "name": "维修保养",
      "fields": []
    },
    "BHV-UCR-SIGN-CONTRACT": {
      "id": "BHV-UCR-SIGN-CONTRACT",
      "name": "签约成交",
      "fields": []
    },
    "BHV-UCR-TRANSFER": {
      "id": "BHV-UCR-TRANSFER",
      "name": "过户交付",
      "fields": []
    },
    "BHV-UCR-HOLD": {
      "id": "BHV-UCR-HOLD",
      "name": "交易暂缓",
      "fields": []
    },
    "BHV-UCR-ESCALATE": {
      "id": "BHV-UCR-ESCALATE",
      "name": "人工复核升级",
      "fields": []
    }
  },
  "dicts": {
    "dict-ucr-buyer-type": {
      "values": [
        "individual",
        "enterprise",
        "leasing"
      ],
      "disabled": [],
      "labels": {
        "individual": "个人",
        "enterprise": "企业",
        "leasing": "租赁公司"
      }
    },
    "dict-ucr-claim-type": {
      "values": [
        "collision",
        "flood",
        "fire",
        "theft",
        "other"
      ],
      "disabled": [],
      "labels": {
        "collision": "碰撞",
        "flood": "水淹",
        "fire": "火烧",
        "theft": "盗抢",
        "other": "其他"
      }
    },
    "dict-ucr-doc-type": {
      "values": [
        "registration",
        "plate",
        "id-card",
        "authorization",
        "invoice",
        "inspection"
      ],
      "disabled": [],
      "labels": {
        "registration": "登记证书",
        "plate": "号牌",
        "id-card": "身份证明",
        "authorization": "授权委托书",
        "invoice": "购车发票",
        "inspection": "检测报告"
      }
    },
    "dict-ucr-emission-std": {
      "values": [
        "china3",
        "china4",
        "china5",
        "china6"
      ],
      "disabled": [],
      "labels": {
        "china3": "国三",
        "china4": "国四",
        "china5": "国五",
        "china6": "国六"
      }
    },
    "dict-ucr-lien-status": {
      "values": [
        "clean",
        "mortgaged",
        "pledged",
        "seized"
      ],
      "disabled": [],
      "labels": {
        "clean": "无抵押",
        "mortgaged": "抵押中",
        "pledged": "质押中",
        "seized": "查封"
      }
    },
    "dict-ucr-seller-type": {
      "values": [
        "individual",
        "dealer",
        "broker"
      ],
      "disabled": [],
      "labels": {
        "individual": "个人",
        "dealer": "经销商",
        "broker": "经纪商"
      }
    },
    "dict-ucr-usage-nature": {
      "values": [
        "non-commercial",
        "ride-hailing",
        "taxi",
        "rental"
      ],
      "disabled": [],
      "labels": {
        "non-commercial": "非营运",
        "ride-hailing": "网约车",
        "taxi": "出租车",
        "rental": "租赁"
      }
    }
  }
}
