import tempfile,unittest
from pathlib import Path
from PIL import Image
from ffxiv_unlock_guide import parse_cards,patch_links,render
A="a"*40
U="https://na.finalfantasyxiv.com/lodestone/topics/detail/"+A
ART="https://img.finalfantasyxiv.com/t/"+A+"_1.png"
class TestGuide(unittest.TestCase):
 def test_source(self):
  html=f"""<h1>Patch 8.0 Notes</h1><h3>New main scenario quests have been added.</h3>
    <img src="{ART}"><h4>New Dawn</h4><p>Disciple of War or Magic level 100</p><p>New Gridania (X:1.0 Y:2.0)</p><p>Named NPC</p><p>Players must first complete the main scenario quest "Prior Quest."</p>
    <h4>???</h4><p>Disciple of War or Magic level 101</p><h3>A new dungeon, The Example, has been added.</h3><img src="{ART}"><table><tr><th>Level Requirement</th><td>Disciple of War or Magic level 100</td></tr><tr><th>Item Level Requirement</th><td>Average item level 750 or above</td></tr></table><h3>New items have been added.</h3>"""
  cards,art=parse_cards(html,U)
  self.assertEqual([c["title"] for c in cards],["New Dawn","The Example"])
  self.assertIn("NPC: Named NPC",cards[0]["details"])
  self.assertIn("Requires: Prior Quest",cards[0]["details"])
  self.assertIn("Lv. 100 · iLvl 750+",cards[1]["details"])
  self.assertEqual(art,[ART])
 def test_no_fake_content(self):
  cards,_=parse_cards("<h3>The following adjustments have been made to the Crucible of the Unbroken:</h3><p>Adjusted damage</p><h3>New furniture has been added.</h3>",U)
  self.assertEqual(cards,[])
 def test_layout(self):
  with tempfile.TemporaryDirectory() as d:
   p=Path(d)/"sample.png";render("8.0",[{"category":"QUEST","title":"Example","details":["Lv. 100","NPC: Someone"],"images":[]}],Image.new("RGB",(1200,400),"#807050"),p)
   self.assertEqual(Image.open(p).size,(1920,1080))
if __name__=="__main__":unittest.main()
