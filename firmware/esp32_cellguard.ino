/*
  CellGuard AI - final ESP32 firmware (matching dashboard patch).
  GPIO21 SDA, GPIO22 SCL, GPIO4 DS18B20, OLED 0x3C.
  Arduino ESP32 core 3.x; libraries: Adafruit GFX, Adafruit SSD1306,
  OneWire, DallasTemperature, ArduinoJson 7. No INA219 library needed.
  Estimated fallback uses nominal 3.7 V, 3300 mAh, 10k ohm load.
  Estimates are NOT measurements or a battery safety verdict.
*/
#include <Wire.h>
#include <WiFi.h>
#include <WebServer.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>
#include <ArduinoJson.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <math.h>

#define SERVICE_UUID "4fafc201-1fb5-459e-8fcc-c5c9c331914b"
#define TELEMETRY_UUID "beb5483e-36e1-4688-b7f5-ea07361b26a8"
#define WIFI_UUID "cba1d466-344c-4be3-ab3f-189f80dd7518"
#define INFO_UUID "d8e3b4a2-71c9-4b68-9689-0ef5b9e07831"
const int SDA_PIN=21, SCL_PIN=22, TEMP_PIN=4;
const float NOMINAL_V=3.7f, LOAD_OHMS=10000.0f, SHUNT_OHMS=0.1f;
const int CAPACITY_MAH=3300;
Adafruit_SSD1306 oled(128,64,&Wire,-1);
OneWire oneWire(TEMP_PIN);
DallasTemperature ds(&oneWire);
WebServer server(80);
BLECharacteristic *telemetry=nullptr, *info=nullptr;
volatile bool connected=false, restartBLE=false;
bool oledOK=false, estimated=false, available=false, tempOK=false;
bool wifiPending=false, serverStarted=false;
uint8_t inaAddress=0;
float voltage=0, current=0, power=0, temperature=NAN;
unsigned long lastSample=0, wifiStart=0;
struct Credentials { char ssid[33]; char pass[65]; };
QueueHandle_t wifiQueue=nullptr;

bool readReg(uint8_t address,uint8_t reg,uint16_t &value) {
  Wire.beginTransmission(address);
  Wire.write(reg);
  if (Wire.endTransmission(false)!=0) return false;
  if (Wire.requestFrom(address,(uint8_t)2)!=2) return false;
  value=((uint16_t)Wire.read()<<8)|(uint16_t)Wire.read();
  return true;
}
bool initINA(uint8_t address) {
  uint16_t cfg;
  if (!readReg(address,0,cfg) || (cfg & 0x4000)) return false;
  Wire.beginTransmission(address);
  Wire.write((uint8_t)0);
  Wire.write((uint8_t)0x39);
  Wire.write((uint8_t)0x9F);
  if (Wire.endTransmission()!=0) return false;
  delay(5);
  return readReg(address,0,cfg) && cfg==0x399F;
}
bool readINA() {
  if (!inaAddress) {
    for (uint8_t a=0x40;a<=0x4F;a++) {
      if (initINA(a)) { inaAddress=a; break; }
    }
  }
  if (!inaAddress) return false;
  uint16_t cfg,bus,shunt;
  if (!readReg(inaAddress,0,cfg) || cfg!=0x399F ||
      !readReg(inaAddress,2,bus) || !readReg(inaAddress,1,shunt) ||
      (bus & 1)) {
    inaAddress=0;
    return false;
  }
  // Standard R100 INA219 shunt: 0.1 ohm. Adjust if module differs.
  const float shuntV=(int16_t)shunt * 0.00001f;
  voltage=(bus>>3)*0.004f + shuntV;
  // VIN+ on battery, VIN- on load: discharge is negative in dashboard.
  current=-shuntV/SHUNT_OHMS;
  power=fabsf(voltage*current);
  return isfinite(voltage)&&isfinite(current)&&isfinite(power);
}
class ServerCallbacks: public BLEServerCallbacks {
  void onConnect(BLEServer*) override { connected=true; }
  void onDisconnect(BLEServer*) override { connected=false; restartBLE=true; }
};
class WifiCallbacks: public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic *c) override {
    String msg=c->getValue().c_str();
    JsonDocument doc;
    if (deserializeJson(doc,msg)) return;
    const char *s=doc["ssid"]|"", *p=doc["pass"]|"";
    if (!strlen(s)||strlen(s)>32||strlen(p)>64||!wifiQueue) return;
    Credentials x={};
    strlcpy(x.ssid,s,sizeof(x.ssid));
    strlcpy(x.pass,p,sizeof(x.pass));
    xQueueOverwrite(wifiQueue,&x);
  }
};
void wifiInfo(const String &s) {
  info->setValue(s.c_str());
  if (connected) info->notify();
}
void serviceWiFi() {
  Credentials x;
  if (wifiQueue && xQueueReceive(wifiQueue,&x,0)==pdTRUE) {
    WiFi.disconnect();
    WiFi.begin(x.ssid,x.pass);
    wifiStart=millis();
    wifiPending=true;
  }
  if (wifiPending && WiFi.status()==WL_CONNECTED) {
    wifiPending=false;
    if (!serverStarted) { server.begin(); serverStarted=true; }
    wifiInfo(String("{\"status\":\"wifi_connected\",\"ip\":\"")+WiFi.localIP().toString()+"\"}");
  } else if (wifiPending && millis()-wifiStart>=20000) {
    wifiPending=false;
    wifiInfo("{\"status\":\"wifi_failed\"}");
  }
  if (serverStarted && WiFi.status()==WL_CONNECTED) server.handleClient();
}
void showOLED() {
  if (!oledOK) return;
  oled.clearDisplay();
  oled.setTextSize(1);
  oled.setTextColor(SSD1306_WHITE);
  oled.setCursor(0,0);
  oled.println("CELLGUARD AI");
  oled.printf("BLE:%s WIFI:%s\n",connected?"ON":"OFF",WiFi.status()==WL_CONNECTED?"ON":"OFF");
  oled.println(estimated?"ELECTRICAL: EST":available?"ELECTRICAL: LIVE":"INA219 OFFLINE");
  if (available) {
    oled.printf("Volt: %.3f V\n",voltage);
    oled.printf("Curr: %.3f mA\n",current*1000);
    oled.printf("Pwr : %.3f mW\n",power*1000);
  } else {
    oled.println("Volt: N/A");
    oled.println("Curr: N/A");
    oled.println("Pwr : N/A");
  }
  if (tempOK) oled.printf("Temp: %.1f C\n",temperature);
  else oled.println("Temp: N/A");
  oled.display();
}
// 20-byte packet fits default BLE ATT MTU, even without MTU negotiation.
// CG, version, flags, signed mV, signed uA, signed centi-C, uW, uptime ms.
void putLE(uint8_t *p,uint32_t value,int n) {
  for(int i=0;i<n;i++) p[i]=(uint8_t)(value>>(8*i));
}
void publishSample() {
  uint8_t packet[20]={0x43,0x47,1,0};
  packet[3]=(estimated?1:0)|(tempOK?2:0);
  putLE(packet+4,(uint32_t)(int32_t)lroundf(voltage*1000),2);
  putLE(packet+6,(uint32_t)(int32_t)lroundf(current*1000000),4);
  putLE(packet+10,tempOK?(uint32_t)(int32_t)lroundf(temperature*100):0,2);
  putLE(packet+12,(uint32_t)lroundf(power*1000000),4);
  putLE(packet+16,(uint32_t)millis(),4);
  if (connected) { telemetry->setValue(packet,sizeof(packet)); telemetry->notify(); }
}
void sample() {
  ds.requestTemperatures();
  temperature=ds.getTempCByIndex(0);
  tempOK=isfinite(temperature)&&temperature>=-55&&temperature<=125;
  const bool measured=readINA();
  estimated=!measured&&connected;
  available=measured||estimated;
  if (estimated) {
    voltage=NOMINAL_V;
    current=-voltage/LOAD_OHMS;
    power=fabsf(voltage*current);
  }
  if (available) {
    Serial.printf("%s V=%.3f I=%.3f mA P=%.3f mW ",estimated?"ESTIMATED":"MEASURED",voltage,current*1000,power*1000);
    if(tempOK) Serial.printf("T=%.2f C\n",temperature); else Serial.println("T=N/A");
    publishSample();
  } else {
    telemetry->setValue("{}");
    Serial.println("INA219 offline; connect BLE for estimated load model");
  }
  showOLED();
}
void setup() {
  Serial.begin(115200);
  Wire.begin(SDA_PIN,SCL_PIN,100000);
  Wire.setTimeOut(30);
  Wire.beginTransmission(0x3C);
  oledOK=Wire.endTransmission()==0 && oled.begin(SSD1306_SWITCHCAPVCC,0x3C,true,false);
  ds.begin();
  ds.setResolution(10);
  Serial.printf("OLED: %s, DS18B20 count: %d\n",oledOK?"OK":"OFFLINE",ds.getDeviceCount());
  Serial.println(readINA()?"INA219 ONLINE":"INA219 OFFLINE");
  WiFi.persistent(false);
  WiFi.mode(WIFI_STA);
  wifiQueue=xQueueCreate(1,sizeof(Credentials));
  BLEDevice::init("CellGuard-ESP32");
  BLEDevice::setMTU(185);
  BLEServer *ble=BLEDevice::createServer();
  ble->setCallbacks(new ServerCallbacks());
  BLEService *svc=ble->createService(SERVICE_UUID);
  telemetry=svc->createCharacteristic(TELEMETRY_UUID,BLECharacteristic::PROPERTY_READ|BLECharacteristic::PROPERTY_NOTIFY);
  telemetry->addDescriptor(new BLE2902());
  telemetry->setValue("{}");
  BLECharacteristic *wifi=svc->createCharacteristic(WIFI_UUID,BLECharacteristic::PROPERTY_WRITE);
  wifi->setCallbacks(new WifiCallbacks());
  info=svc->createCharacteristic(INFO_UUID,BLECharacteristic::PROPERTY_READ|BLECharacteristic::PROPERTY_NOTIFY);
  info->addDescriptor(new BLE2902());
  info->setValue("{\"name\":\"CellGuard-ESP32\",\"hw\":\"v1\",\"model\":\"Li-Ion-1S\"}");
  svc->start();
  BLEAdvertising *adv=BLEDevice::getAdvertising();
  adv->addServiceUUID(SERVICE_UUID);
  adv->setScanResponse(true);
  BLEDevice::startAdvertising();
  server.on("/api/telemetry",HTTP_GET,[](){
    server.sendHeader("Access-Control-Allow-Origin","*");
    if (!available || (estimated&&!connected)) {
      server.send(503,"application/json","{\"error\":\"Electrical telemetry unavailable\"}");
      return;
    }
    JsonDocument doc;
    doc["voltage"]=voltage;
    doc["current"]=current;
    doc["power"]=power;
    if (tempOK) doc["temperature"]=temperature; else doc["temperature"]=nullptr;
    doc["estimated"]=estimated;
    doc["capacity_mAh"]=CAPACITY_MAH;
    doc["timestamp"]=millis();
    doc["device"]="ESP32-CellGuard";
    doc["ip"]=WiFi.localIP().toString();
    String body;
    serializeJson(doc,body);
    server.send(200,"application/json",body);
  });
  server.on("/api/telemetry",HTTP_OPTIONS,[](){
    server.sendHeader("Access-Control-Allow-Origin","*");
    server.sendHeader("Access-Control-Allow-Methods","GET, OPTIONS");
    server.sendHeader("Access-Control-Allow-Headers","Content-Type");
    server.send(204);
  });
  Serial.println("BLE READY: CellGuard-ESP32");
  showOLED();
}
void loop() {
  if (restartBLE) {
    restartBLE=false;
    telemetry->setValue("{}");
    if (estimated) { estimated=false; available=false; showOLED(); }
    BLEDevice::startAdvertising();
  }
  if (millis()-lastSample>=1000) { lastSample=millis(); sample(); }
  serviceWiFi();
  delay(10);
}
